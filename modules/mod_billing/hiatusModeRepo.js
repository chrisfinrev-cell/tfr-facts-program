'use strict';

const { toYearMonthUtc } = require('../../lib/createRequestHiatusModeHandler');

/**
 * Postgres HiatusModeRepo backed by user_hiatus_periods + audit notice table.
 */

function auditMonthFirstUtc(targetAuditMonth) {
  const [y, m] = targetAuditMonth.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)).toISOString();
}

function mapHiatusRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    status: row.status,
    hiatusStartUtc: new Date(row.hiatus_start_utc).toISOString(),
    hiatusEndUtc: new Date(row.hiatus_end_utc).toISOString(),
    reconciliationDeadlineUtc: new Date(
      row.reconciliation_deadline_utc
    ).toISOString()
  };
}

function createHiatusModeRepo(pool) {
  return {
    async getAuditNoticeForMonth(targetAuditMonth) {
      let auditNoticeSentAtUtc = null;
      try {
        const notice = await pool.query(
          `
          SELECT sent_at_utc
          FROM audit_notices
          WHERE target_audit_month = $1
          ORDER BY sent_at_utc DESC
          LIMIT 1
          `,
          [targetAuditMonth]
        );
        if (notice.rows[0] && notice.rows[0].sent_at_utc) {
          auditNoticeSentAtUtc = new Date(
            notice.rows[0].sent_at_utc
          ).toISOString();
        }
      } catch (_) {
        /* audit_notices may not exist yet — treat as no notice sent */
      }

      return {
        targetAuditMonth,
        auditMonthFirstUtc: auditMonthFirstUtc(targetAuditMonth),
        auditNoticeSentAtUtc
      };
    },

    async getExistingHiatusForMonth(userId, targetAuditMonth) {
      const res = await pool.query(
        `
        SELECT id, status, hiatus_start_utc, hiatus_end_utc, reconciliation_deadline_utc
        FROM user_hiatus_periods
        WHERE user_id = $1 AND target_audit_month = $2
        LIMIT 1
        `,
        [userId, targetAuditMonth]
      );
      return mapHiatusRow(res.rows[0] || null);
    },

    async createHiatusPeriod(params) {
      // Ensure governance profile exists (FK)
      await pool.query(
        `
        INSERT INTO user_governance_profiles (user_id)
        VALUES ($1)
        ON CONFLICT (user_id) DO NOTHING
        `,
        [params.userId]
      );

      const res = await pool.query(
        `
        INSERT INTO user_hiatus_periods (
          user_id,
          target_audit_month,
          audit_notice_sent_at_utc,
          requested_at_utc,
          hiatus_start_utc,
          hiatus_end_utc,
          reconciliation_deadline_utc,
          status
        )
        VALUES (
          $1, $2, $3::timestamptz, $4::timestamptz,
          $5::timestamptz, $6::timestamptz, $7::timestamptz, 'ACTIVE'
        )
        RETURNING id, status, hiatus_start_utc, hiatus_end_utc, reconciliation_deadline_utc
        `,
        [
          params.userId,
          params.targetAuditMonth,
          params.auditNoticeSentAtUtc,
          params.requestedAtUtc,
          params.hiatusStartUtc,
          params.hiatusEndUtc,
          params.reconciliationDeadlineUtc
        ]
      );

      return mapHiatusRow(res.rows[0]);
    }
  };
}

module.exports = {
  createHiatusModeRepo,
  auditMonthFirstUtc,
  toYearMonthUtc
};
