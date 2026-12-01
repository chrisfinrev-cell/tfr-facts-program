'use strict';

/**
 * Postgres NoticeRecipientLookup for master-cron courtesy notices (email + SMS).
 * SMS only when sms_courtesy_opt_in = TRUE and phone_e164 is set.
 *
 * @param {import('pg').Pool} pool
 * @returns {import('../lib/masterCronNoticeHandlers').NoticeRecipientLookup}
 */
function createNoticeRecipientLookupPgRepo(pool) {
  const lookup = {
    /**
     * Active or waived accounts due for the 1st–7th (UTC) reconciliation audit window.
     * Excludes users already in ACTIVE Hiatus Mode for `auditMonth`.
     * @param {string} auditMonth YYYY-MM
     */
    async getAuditNoticeRecipients(auditMonth) {
      const res = await pool.query(
        `
        SELECT
          u.id AS user_id,
          NULLIF(
            split_part(TRIM(COALESCE(u.name, '')), ' ', 1),
            ''
          ) AS first_name,
          NULLIF(TRIM(u.email), '') AS email,
          CASE
            WHEN COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
              THEN NULLIF(TRIM(u.phone_e164), '')
            ELSE NULL
          END AS phone,
          COALESCE(gp.strike_count, 0)::int AS strike_count,
          TO_CHAR(
            (TO_DATE($1 || '-01', 'YYYY-MM-DD') - INTERVAL '1 month'),
            'YYYY-MM'
          ) AS collection_month,
          TO_CHAR(
            (TO_DATE($1 || '-01', 'YYYY-MM-DD') + INTERVAL '1 month'),
            'YYYY-MM-DD'
          ) AS payout_delivery_date_utc
        FROM users u
        INNER JOIN user_governance_profiles gp
          ON gp.user_id = u.id
        LEFT JOIN user_hiatus_periods hp
          ON hp.user_id = u.id
         AND hp.target_audit_month = $1
         AND hp.status = 'ACTIVE'
        WHERE (
          gp.subscription_active = TRUE
          OR gp.has_subscription_waiver = TRUE
        )
          AND hp.id IS NULL
          AND (
            NULLIF(TRIM(u.email), '') IS NOT NULL
            OR (
              COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
              AND NULLIF(TRIM(u.phone_e164), '') IS NOT NULL
            )
          )
        ORDER BY u.id ASC
        `,
        [auditMonth]
      );

      return res.rows.map((row) => ({
        userId: row.user_id,
        firstName: row.first_name,
        email: row.email,
        phone: row.phone,
        strikeCount: Number(row.strike_count) || 0,
        collectionMonth: row.collection_month,
        payoutDeliveryDateUtc: row.payout_delivery_date_utc
      }));
    },

    /**
     * Users in ACTIVE Hiatus Mode for `targetAuditMonth`, with deferred
     * PENDING_HIATUS_RECONCILIATION cents from collection month (−1).
     * @param {string} targetAuditMonth YYYY-MM
     */
    async getActiveHiatusReminders(targetAuditMonth) {
      const res = await pool.query(
        `
        SELECT
          u.id AS user_id,
          NULLIF(
            split_part(TRIM(COALESCE(u.name, '')), ' ', 1),
            ''
          ) AS first_name,
          NULLIF(TRIM(u.email), '') AS email,
          CASE
            WHEN COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
              THEN NULLIF(TRIM(u.phone_e164), '')
            ELSE NULL
          END AS phone,
          TO_CHAR(
            (TO_DATE($1 || '-01', 'YYYY-MM-DD') - INTERVAL '1 month'),
            'YYYY-MM'
          ) AS collection_month,
          hp.reconciliation_deadline_utc::text AS reconciliation_deadline_utc,
          COALESCE(SUM(ca.amount_cents), 0)::text AS deferred_commission_cents
        FROM user_hiatus_periods hp
        INNER JOIN users u
          ON u.id = hp.user_id
        LEFT JOIN commission_allocations ca
          ON ca.recipient_user_id = hp.user_id
         AND ca.collection_month = TO_CHAR(
               (TO_DATE($1 || '-01', 'YYYY-MM-DD') - INTERVAL '1 month'),
               'YYYY-MM'
             )
         AND ca.status = 'PENDING_HIATUS_RECONCILIATION'
        WHERE hp.target_audit_month = $1
          AND hp.status = 'ACTIVE'
          AND (
            NULLIF(TRIM(u.email), '') IS NOT NULL
            OR (
              COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
              AND NULLIF(TRIM(u.phone_e164), '') IS NOT NULL
            )
          )
        GROUP BY
          u.id,
          u.name,
          u.email,
          u.phone_e164,
          u.sms_courtesy_opt_in,
          hp.reconciliation_deadline_utc
        ORDER BY u.id ASC
        `,
        [targetAuditMonth]
      );

      return res.rows.map((row) => ({
        userId: row.user_id,
        firstName: row.first_name,
        email: row.email,
        phone: row.phone,
        collectionMonth: row.collection_month,
        reconciliationDeadlineUtc: new Date(
          row.reconciliation_deadline_utc
        ).toISOString(),
        deferredCommissionCents: Number(row.deferred_commission_cents ?? '0')
      }));
    },

    /**
     * Contact info + FORFEITED commission cents after 7th-of-month strike 3.
     * @param {{ userId: string|number, collectionMonth: string }} params
     */
    async getUserContactAndForfeitedCents(params) {
      const res = await pool.query(
        `
        SELECT
          NULLIF(
            split_part(TRIM(COALESCE(u.name, '')), ' ', 1),
            ''
          ) AS first_name,
          NULLIF(TRIM(u.email), '') AS email,
          CASE
            WHEN COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
              THEN NULLIF(TRIM(u.phone_e164), '')
            ELSE NULL
          END AS phone,
          COALESCE(
            (
              SELECT SUM(ca.amount_cents)
              FROM commission_allocations ca
              WHERE ca.recipient_user_id = u.id
                AND ca.collection_month = $2
                AND ca.status = 'FORFEITED'
            ),
            0
          )::text AS forfeited_commission_cents
        FROM users u
        WHERE u.id = $1::int
        `,
        [Number(params.userId), params.collectionMonth]
      );

      const row = res.rows[0];
      if (!row) {
        return {
          firstName: null,
          email: null,
          phone: null,
          forfeitedCommissionCents: 0
        };
      }

      return {
        firstName: row.first_name,
        email: row.email,
        phone: row.phone,
        forfeitedCommissionCents: Number(row.forfeited_commission_cents ?? '0')
      };
    }
  };

  // Backward-compatible alias
  lookup.getUserEmailAndForfeitedCents = lookup.getUserContactAndForfeitedCents;
  return lookup;
}

/** @deprecated Prefer createNoticeRecipientLookupPgRepo */
const createMasterCronNoticeLookup = createNoticeRecipientLookupPgRepo;

module.exports = {
  createNoticeRecipientLookupPgRepo,
  createMasterCronNoticeLookup
};
