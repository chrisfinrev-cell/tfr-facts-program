/**
 * Monthly allocation audit (affiliate heartbeat complete).
 * Gates: income confirmed, every expense bucketed, 1st–7th UTC window,
 * optional ±10pt alignment acknowledgement (90-point / Day-31 review).
 *
 * Live schema mapping (vs draft columns):
 *   entry_type      → type
 *   bucket_code     → category_id (+ transaction_allocations for splits)
 *   occurred_at_utc → occurred_at
 *   merchant_name   → description
 *   collection_month→ derived from transaction_date / occurred_at
 */

'use strict';

const {
  loadTransactionColumns,
  loadAllocationColumns,
  moneyExpression,
  allocationAmountExpression,
  sanitizeNumber
} = require('../../lib/transaction-columns');

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

function isWithinFirstToSeventhUtc(date = new Date()) {
  const dayUtc = date.getUTCDate();
  return dayUtc >= 1 && dayUtc <= 7;
}

function currentAuditMonthUtc(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Audit month YYYY-MM → previous calendar month (collection period).
 * e.g. "2026-12" → "2026-11"
 */
function deriveCollectionMonthFromAuditMonth(auditMonth) {
  if (typeof auditMonth !== 'string') return null;
  const match = YEAR_MONTH_REGEX.exec(auditMonth.trim());
  if (!match) return null;
  let year = Number(match[1]);
  let month = Number(match[2]) - 1; // previous calendar month
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${year}-${String(month).padStart(2, '0')}`;
}

function collectionMonthSql(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `TO_CHAR(COALESCE(${p}transaction_date, (${p}occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
}

function txnDateSql(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `COALESCE(${p}transaction_date, (${p}occurred_at AT TIME ZONE 'UTC')::date)`;
}

/** Expense has no FACTS bucket (category_id / split allocations). */
function uncategorizedExpensePredicate(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `
    (
      (
        COALESCE(${p}is_split, FALSE) = FALSE
        AND ${p}category_id IS NULL
      )
      OR (
        ${p}is_split = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM transaction_allocations ta
          WHERE ta.transaction_id = ${p}id
            AND (
              ta.category_id IS NOT NULL
              OR NULLIF(BTRIM(COALESCE(ta.bucket_slug, '')), '') IS NOT NULL
            )
        )
      )
    )
  `;
}

async function listUncategorizedExpenses(pool, userId, collectionMonth) {
  const txnCols = await loadTransactionColumns(pool);
  const moneyT = moneyExpression(txnCols, 't');
  const cm = collectionMonthSql('t');
  const dateExpr = txnDateSql('t');

  const expenseRes = await pool.query(
    `
    SELECT
      t.id,
      t.occurred_at AS occurred_at_utc,
      ${dateExpr} AS date,
      t.description AS merchant_name,
      t.description,
      t.amount_cents,
      ${moneyT} AS amount,
      ${cm} AS collection_month,
      t.category_id,
      t.is_split,
      t.type
    FROM transactions t
    WHERE t.user_id = $1::int
      AND ${cm} = $2::text
      AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
      AND ${uncategorizedExpensePredicate('t')}
    ORDER BY t.occurred_at ASC, t.id ASC
    LIMIT 500
    `,
    [userId, collectionMonth]
  );

  return expenseRes.rows.map((row) => ({
    id: row.id,
    occurredAtUtc: row.occurred_at_utc
      ? new Date(row.occurred_at_utc).toISOString()
      : null,
    merchantName: row.merchant_name || null,
    description: row.description || null,
    amountCents: Number(row.amount_cents != null ? row.amount_cents : Math.round(sanitizeNumber(row.amount) * 100)),
    amount: sanitizeNumber(row.amount),
    collectionMonth: row.collection_month,
    date: row.date,
    categoryId: row.category_id,
    isSplit: row.is_split === true,
    type: row.type
  }));
}

async function listMisalignedBuckets(pool, userId, collectionMonth, incomeTotal) {
  const txnCols = await loadTransactionColumns(pool);
  const allocCols = await loadAllocationColumns(pool);
  const moneyT = moneyExpression(txnCols, 't');
  const moneyAlloc = allocationAmountExpression(allocCols, 'ta');
  const cm = collectionMonthSql('t');

  const alignmentResult = await pool.query(
    `
    WITH expense_by_category AS (
      SELECT t.category_id, SUM(${moneyT}) AS spent
      FROM transactions t
      WHERE t.user_id = $1::int
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
        AND ${cm} = $2::text
        AND COALESCE(t.is_split, FALSE) = FALSE
        AND t.category_id IS NOT NULL
      GROUP BY t.category_id
      UNION ALL
      SELECT ta.category_id, SUM(${moneyAlloc}) AS spent
      FROM transaction_allocations ta
      JOIN transactions t ON t.id = ta.transaction_id
      WHERE t.user_id = $1::int
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
        AND t.is_split = TRUE
        AND ${cm} = $2::text
        AND ta.category_id IS NOT NULL
      GROUP BY ta.category_id
    ),
    spent AS (
      SELECT category_id, SUM(spent) AS spent FROM expense_by_category GROUP BY category_id
    )
    SELECT
      c.id,
      c.name,
      c.slug,
      COALESCE(ua.percentage, ac.percentage, 0)::float AS target_percentage,
      COALESCE(s.spent, 0)::float AS spent,
      CASE
        WHEN $3::float > 0
        THEN ROUND((COALESCE(s.spent, 0) / $3::float * 100.0)::numeric, 1)
        ELSE 0
      END::float AS actual_spend_percentage
    FROM categories c
    LEFT JOIN allocation_config ac ON ac.category_id = c.id
    LEFT JOIN user_allocations ua ON ua.category_id = c.id AND ua.user_id = $1
    LEFT JOIN spent s ON s.category_id = c.id
    WHERE COALESCE(ua.percentage, ac.percentage, 0) > 0
       OR COALESCE(s.spent, 0) > 0
    ORDER BY c.sort_order NULLS LAST, c.name
    `,
    [userId, collectionMonth, incomeTotal]
  );

  return alignmentResult.rows
    .map((row) => {
      const target = Number(row.target_percentage) || 0;
      const actual = Number(row.actual_spend_percentage) || 0;
      const variance = Math.round((actual - target) * 10) / 10;
      return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        targetPercentage: target,
        actualSpendPercentage: actual,
        spent: Number(row.spent) || 0,
        variancePoints: variance,
        misaligned: Math.abs(variance) >= 10
      };
    })
    .filter((b) => b.misaligned);
}

async function sumPeriodIncome(pool, userId, collectionMonth) {
  const txnCols = await loadTransactionColumns(pool);
  const moneyT = moneyExpression(txnCols, 't');
  const cm = collectionMonthSql('t');
  const r = await pool.query(
    `
    SELECT COALESCE(SUM(${moneyT}), 0)::float AS income_total
    FROM transactions t
    WHERE t.user_id = $1::int
      AND ${cm} = $2::text
      AND COALESCE(LOWER(TRIM(t.type)), '') = 'income'
    `,
    [userId, collectionMonth]
  );
  return sanitizeNumber(r.rows[0] && r.rows[0].income_total);
}

/**
 * Persist monthly audit completion after a successful /api/audit/complete verification.
 * Signed Founder and Prime 100 members can complete the audit without an affiliate record.
 */
async function persistAffiliateHeartbeatAfterAudit(pool, ctx) {
  const userId = ctx && ctx.userId;
  if (!userId) return;

  let signedMemberWithoutAffiliate = false;
  try {
    const { tableExists } = require('../../lib/transaction-columns');
    const affColRes = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'affiliates'`
    );
    const affCols = new Set(affColRes.rows.map((r) => r.column_name));
    const affSelect = ['id']
      .concat(['status', 'heartbeat_status', 'last_audit_status'].filter((c) => affCols.has(c)))
      .join(', ');

    const affResult = await pool.query(
      `SELECT ${affSelect} FROM affiliates WHERE user_id = $1`,
      [userId]
    );
    const aff = affResult.rows[0] || null;
    if (!aff) {
      if (!(await tableExists(pool, 'cohort_agreements_signed'))) return;
      const hasInvites = await tableExists(pool, 'cohort_invites');
      // Match the signed-member criteria used by monthly reminders.
      const signed = await pool.query(
        `SELECT 1
           FROM public.cohort_agreements_signed s
           ${hasInvites ? 'LEFT JOIN public.cohort_invites i ON i.id = s.invite_id' : ''}
          WHERE s.user_id = $1
            AND UPPER(s.cohort_type) IN ('FOUNDER', 'PRIME100', 'PRIME_100')
            AND s.accepted_terms = TRUE
            AND s.accepted_audit_forfeiture = TRUE
            ${hasInvites ? "AND UPPER(COALESCE(i.code, '')) NOT LIKE 'FIN-REV-%' AND UPPER(COALESCE(i.status, '')) <> 'REVOKED'" : ''}
          LIMIT 1`,
        [userId]
      );
      if (!signed.rows.length) return;
      signedMemberWithoutAffiliate = true;
    }
    if (aff && aff.status && !['active', 'at_risk'].includes(aff.status)) return;
    if (aff && aff.heartbeat_status === 'forfeited') return;

    const { getCurrentMonthYear } = require('../../jobs/heartbeat-compliance');
    const monthYear = getCurrentMonthYear();
    const req = ctx.req || {};
    const ipAddress =
      (req.headers &&
        req.headers['x-forwarded-for'] &&
        String(req.headers['x-forwarded-for']).split(',')[0]) ||
      req.ip ||
      null;
    const userAgent = (req.headers && req.headers['user-agent']) || null;
    const notesParts = [];
    if (ctx.allocationVarianceRecognized) {
      notesParts.push('Eligible for 90-point adjustment review');
    }

    const hasHeartbeats = await tableExists(pool, 'affiliate_heartbeats');
    if (!hasHeartbeats && signedMemberWithoutAffiliate) {
      throw new Error('Monthly audit storage is unavailable');
    }
    if (hasHeartbeats) {
      await pool.query(
        `
        INSERT INTO affiliate_heartbeats
          (user_id, month_year, completed_at, notes, signature_name, signature_confirmed,
           allocation_audit_reviewed, transaction_ledger_reviewed, ip_address, user_agent)
        VALUES ($1, $2, NOW(), $3, $4, true, true, true, $5, $6)
        ON CONFLICT (user_id, month_year) DO UPDATE SET
          completed_at = NOW(),
          signature_name = EXCLUDED.signature_name,
          signature_confirmed = true,
          allocation_audit_reviewed = true,
          transaction_ledger_reviewed = true,
          ip_address = EXCLUDED.ip_address,
          user_agent = EXCLUDED.user_agent,
          notes = EXCLUDED.notes
        `,
        [
          userId,
          monthYear,
          notesParts.length ? notesParts.join(' | ') : null,
          'monthly-audit-attestation',
          ipAddress,
          userAgent
        ]
      );
    }

    if (!aff) return;

    const setParts = [];
    const params = [];
    if (affCols.has('last_heartbeat_date')) {
      setParts.push('last_heartbeat_date = CURRENT_DATE');
    }
    if (affCols.has('last_audit_status')) {
      setParts.push(`last_audit_status = 'completed'`);
    }
    if (affCols.has('affiliate_monthly_status') && affCols.has('compliance_hold_month')) {
      params.push(monthYear);
      setParts.push(`affiliate_monthly_status = CASE
        WHEN compliance_hold_month = $${params.length} THEN 'active'
        ELSE affiliate_monthly_status
      END`);
    }
    if (affCols.has('commissions_on_compliance_hold') && affCols.has('compliance_hold_month')) {
      if (!params.includes(monthYear)) params.push(monthYear);
      const p = params.indexOf(monthYear) + 1;
      setParts.push(`commissions_on_compliance_hold = CASE
        WHEN compliance_hold_month = $${p} THEN false
        ELSE commissions_on_compliance_hold
      END`);
    }
    if (affCols.has('orphan_placement_eligible') && affCols.has('compliance_hold_month')) {
      if (!params.includes(monthYear)) params.push(monthYear);
      const p = params.indexOf(monthYear) + 1;
      setParts.push(`orphan_placement_eligible = CASE
        WHEN compliance_hold_month = $${p} THEN true
        ELSE orphan_placement_eligible
      END`);
    }
    if (affCols.has('updated_at')) {
      setParts.push('updated_at = NOW()');
    }
    if (setParts.length) {
      params.push(aff.id);
      await pool.query(
        `UPDATE affiliates SET ${setParts.join(', ')} WHERE id = $${params.length}`,
        params
      );
    }
  } catch (err) {
    console.error('persistAffiliateHeartbeatAfterAudit soft-fail:', err.message);
    if (signedMemberWithoutAffiliate) throw err;
  }
}

/**
 * Factory: wraps lib/completeMonthlyAudit and persists affiliate heartbeat on success.
 */
function createCompleteMonthlyAuditHandler(pool, nowProvider = () => new Date()) {
  const { createCompleteMonthlyAuditHandler: createCore } = require('../../lib/completeMonthlyAudit');
  return createCore(pool, nowProvider, {
    afterComplete: (ctx) => persistAffiliateHeartbeatAfterAudit(pool, ctx)
  });
}

function createUncategorizedExpensesHandler(pool, nowProvider = () => new Date()) {
  return async function getUncategorizedExpenses(req, res) {
    const userId = Number(req.userId || (req.session && req.session.userId));
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ error: 'Authenticated user is required.' });
      return;
    }

    const rawAuditMonth =
      (typeof req.query.auditMonth === 'string' && req.query.auditMonth.trim()) ||
      currentAuditMonthUtc(nowProvider());
    const collectionMonth =
      (typeof req.query.collectionMonth === 'string' &&
        YEAR_MONTH_REGEX.test(req.query.collectionMonth.trim()) &&
        req.query.collectionMonth.trim()) ||
      deriveCollectionMonthFromAuditMonth(rawAuditMonth);

    if (!collectionMonth) {
      res.status(400).json({ error: 'Valid auditMonth or collectionMonth (YYYY-MM) is required.' });
      return;
    }

    try {
      const uncategorizedExpenses = await listUncategorizedExpenses(pool, userId, collectionMonth);
      res.json({
        auditMonth: rawAuditMonth,
        collectionMonth,
        uncategorizedExpenseCount: uncategorizedExpenses.length,
        uncategorizedExpenses,
        allExpensesBucketed: uncategorizedExpenses.length === 0
      });
    } catch (error) {
      console.error('Error listing uncategorized expenses:', error);
      res.status(500).json({ error: 'Failed to load uncategorized expenses.' });
    }
  };
}

module.exports = {
  YEAR_MONTH_REGEX,
  isWithinFirstToSeventhUtc,
  currentAuditMonthUtc,
  deriveCollectionMonthFromAuditMonth,
  listUncategorizedExpenses,
  listMisalignedBuckets,
  sumPeriodIncome,
  persistAffiliateHeartbeatAfterAudit,
  createCompleteMonthlyAuditHandler,
  createUncategorizedExpensesHandler
};
