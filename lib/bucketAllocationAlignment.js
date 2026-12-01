'use strict';

/**
 * GET/POST bucket allocation alignment for monthly audit / 90-point review.
 *
 * 90-point adjustment is prompted only when:
 *   - ≥3 collection months (~90 days) of consistent bucketed expense data, AND
 *   - current collection month has allocation variance beyond tolerance.
 *
 * Live Neon maps draft columns → category_id / derived collection month / type /
 * user_allocations + allocation_config.
 */

const { FACTS_BUCKET_CODES } = require('./batchAssignExpenseBuckets');
const { deriveCollectionMonthFromAuditMonth } = require('./completeMonthlyAudit');

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DEFAULT_TOLERANCE_PCT = 2.0;
const REQUIRED_CONSISTENT_MONTHS = 3; // 3 full collection months = 90-day consistency mark
const REQUIRED_CONSISTENT_DAYS = 90;

function resolveCollectionMonth(rawCollectionMonth, rawAuditMonth) {
  if (typeof rawCollectionMonth === 'string' && YEAR_MONTH_REGEX.test(rawCollectionMonth.trim())) {
    return rawCollectionMonth.trim();
  }
  if (typeof rawAuditMonth === 'string') {
    return deriveCollectionMonthFromAuditMonth(rawAuditMonth);
  }
  return null;
}

function resolveTolerancePct(rawTolerance) {
  if (typeof rawTolerance === 'number' && Number.isFinite(rawTolerance) && rawTolerance >= 0) {
    return rawTolerance;
  }
  if (typeof rawTolerance === 'string' && rawTolerance.trim().length > 0) {
    const parsed = Number(rawTolerance.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_TOLERANCE_PCT;
}

function collectionMonthExpr(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `TO_CHAR(COALESCE(${p}transaction_date, (${p}occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
}

/** Shared alignment SQL — params: $1 user_id, $2 collection_month, $3 tolerancePct */
function buildAlignmentSql() {
  const monthExpr = collectionMonthExpr('t');
  return `
    WITH default_matrix(bucket_code, slug, default_target_pct, sort_order) AS (
      VALUES
        ('NECESSITIES', 'necessities', 50.00::numeric(6,2), 1),
        ('VELOCITY',    'velocity',    10.00::numeric(6,2), 2),
        ('RESERVES',    'reserve',     10.00::numeric(6,2), 3),
        ('GROWTH',      'growth',      10.00::numeric(6,2), 4),
        ('LIFESTYLE',   'lifestyle',   10.00::numeric(6,2), 5),
        ('LEGACY',      'legacy',      10.00::numeric(6,2), 6)
    ),
    user_targets AS (
      SELECT
        dm.bucket_code,
        dm.sort_order,
        COALESCE(
          ua.percentage::numeric(6,2),
          ac.percentage::numeric(6,2),
          dm.default_target_pct
        ) AS target_pct,
        (ua.percentage IS NOT NULL) AS is_custom_target,
        TO_CHAR(ua.created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS effective_from_month
      FROM default_matrix dm
      LEFT JOIN categories c
        ON LOWER(c.slug) = dm.slug
      LEFT JOIN user_allocations ua
        ON ua.user_id = $1::int
       AND ua.category_id = c.id
       AND COALESCE(ua.is_temporary, FALSE) = FALSE
      LEFT JOIN allocation_config ac
        ON ac.category_id = c.id
    ),
    target_baseline AS (
      SELECT
        COALESCE(
          MAX(effective_from_month),
          (
            SELECT MIN(${monthExpr})
            FROM transactions t
            WHERE t.user_id = $1::int
              AND ${monthExpr} <= $2::text
              AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
          ),
          $2::text
        ) AS baseline_month
      FROM user_targets
    ),
    consistency_window AS (
      SELECT
        COUNT(DISTINCT ${monthExpr})::int AS completed_consistent_months
      FROM transactions t
      CROSS JOIN target_baseline tb
      WHERE t.user_id = $1::int
        AND ${monthExpr} >= tb.baseline_month
        AND ${monthExpr} <= $2::text
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
        AND (
          (
            COALESCE(t.is_split, FALSE) = FALSE
            AND t.category_id IS NOT NULL
          )
          OR (
            t.is_split = TRUE
            AND EXISTS (
              SELECT 1 FROM transaction_allocations ta
              WHERE ta.transaction_id = t.id
                AND (
                  ta.category_id IS NOT NULL
                  OR NULLIF(BTRIM(COALESCE(ta.bucket_slug, '')), '') IS NOT NULL
                )
            )
          )
        )
    ),
    bucket_spend AS (
      SELECT
        dm.bucket_code,
        SUM(spend_cents)::bigint AS actual_cents
      FROM (
        SELECT
          CASE LOWER(c.slug)
            WHEN 'necessities' THEN 'NECESSITIES'
            WHEN 'velocity' THEN 'VELOCITY'
            WHEN 'reserve' THEN 'RESERVES'
            WHEN 'reserves' THEN 'RESERVES'
            WHEN 'growth' THEN 'GROWTH'
            WHEN 'lifestyle' THEN 'LIFESTYLE'
            WHEN 'legacy' THEN 'LEGACY'
            ELSE UPPER(c.slug)
          END AS bucket_code,
          COALESCE(t.amount_cents, ROUND(COALESCE(t.amount, 0) * 100)::bigint, 0)::bigint AS spend_cents
        FROM transactions t
        JOIN categories c ON c.id = t.category_id
        WHERE t.user_id = $1::int
          AND ${monthExpr} = $2::text
          AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
          AND COALESCE(t.is_split, FALSE) = FALSE
          AND t.category_id IS NOT NULL

        UNION ALL

        SELECT
          CASE LOWER(COALESCE(c.slug, ta.bucket_slug))
            WHEN 'necessities' THEN 'NECESSITIES'
            WHEN 'velocity' THEN 'VELOCITY'
            WHEN 'reserve' THEN 'RESERVES'
            WHEN 'reserves' THEN 'RESERVES'
            WHEN 'growth' THEN 'GROWTH'
            WHEN 'lifestyle' THEN 'LIFESTYLE'
            WHEN 'legacy' THEN 'LEGACY'
            ELSE UPPER(COALESCE(c.slug, ta.bucket_slug))
          END AS bucket_code,
          COALESCE(
            ta.amount_cents,
            ROUND(COALESCE(ta.amount, 0) * 100)::bigint,
            0
          )::bigint AS spend_cents
        FROM transaction_allocations ta
        JOIN transactions t ON t.id = ta.transaction_id
        LEFT JOIN categories c ON c.id = ta.category_id
        WHERE t.user_id = $1::int
          AND ${monthExpr} = $2::text
          AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
          AND t.is_split = TRUE
          AND (
            ta.category_id IS NOT NULL
            OR NULLIF(BTRIM(COALESCE(ta.bucket_slug, '')), '') IS NOT NULL
          )
      ) spent
      JOIN default_matrix dm ON dm.bucket_code = spent.bucket_code
      GROUP BY dm.bucket_code
    ),
    total_spend AS (
      SELECT COALESCE(SUM(actual_cents), 0)::bigint AS total_expense_cents
      FROM bucket_spend
    ),
    bucket_comparison AS (
      SELECT
        ut.bucket_code,
        ut.sort_order,
        ut.target_pct,
        ut.is_custom_target,
        COALESCE(bs.actual_cents, 0)::bigint AS actual_cents,
        ts.total_expense_cents,
        cw.completed_consistent_months,
        (cw.completed_consistent_months * 30)::int AS days_consistent_on_targets,
        CASE
          WHEN ts.total_expense_cents > 0
          THEN ROUND(
            (COALESCE(bs.actual_cents, 0)::numeric / ts.total_expense_cents::numeric) * 100,
            2
          )
          ELSE 0.00::numeric(6,2)
        END AS actual_pct
      FROM user_targets ut
      LEFT JOIN bucket_spend bs ON bs.bucket_code = ut.bucket_code
      CROSS JOIN total_spend ts
      CROSS JOIN consistency_window cw
    )
    SELECT
      bc.bucket_code,
      bc.target_pct,
      bc.is_custom_target,
      bc.actual_cents,
      bc.total_expense_cents,
      bc.actual_pct,
      ROUND(bc.actual_pct - bc.target_pct, 2) AS variance_pct,
      (
        bc.total_expense_cents > 0
        AND ABS(bc.actual_pct - bc.target_pct) > $3::numeric
      ) AS bucket_out_of_alignment,
      bc.completed_consistent_months,
      bc.days_consistent_on_targets
    FROM bucket_comparison bc
    ORDER BY bc.sort_order ASC
  `;
}

function mapAlignmentResult(userId, collectionMonth, tolerancePct, rows) {
  const totalExpenseCents = rows.length > 0 ? Number(rows[0].total_expense_cents) : 0;
  const completedConsistentMonths =
    rows.length > 0 ? Number(rows[0].completed_consistent_months) : 0;
  const daysConsistentOnTargets =
    rows.length > 0
      ? Number(rows[0].days_consistent_on_targets)
      : completedConsistentMonths * 30;

  const has90DaysConsistentData =
    completedConsistentMonths >= REQUIRED_CONSISTENT_MONTHS &&
    daysConsistentOnTargets >= REQUIRED_CONSISTENT_DAYS;

  const buckets = rows.map((row) => ({
    bucketCode: row.bucket_code,
    targetPct: Number(row.target_pct),
    isCustomTarget: Boolean(row.is_custom_target),
    actualCents: Number(row.actual_cents),
    actualPct: Number(row.actual_pct),
    variancePct: Number(row.variance_pct),
    bucketOutOfAlignment: Boolean(row.bucket_out_of_alignment)
  }));

  const bucketOrderMap = new Map(FACTS_BUCKET_CODES.map((code, idx) => [code, idx]));
  buckets.sort(
    (a, b) => (bucketOrderMap.get(a.bucketCode) ?? 99) - (bucketOrderMap.get(b.bucketCode) ?? 99)
  );

  const usesCustomTargets = buckets.some((b) => b.isCustomTarget);
  const outOfAlignmentBuckets = buckets
    .filter((b) => b.bucketOutOfAlignment)
    .map((b) => b.bucketCode);
  const hasAllocationVariance = outOfAlignmentBuckets.length > 0;
  const prompt90PointAdjustmentReview = has90DaysConsistentData && hasAllocationVariance;

  return {
    ok: true,
    userId,
    collectionMonth,
    tolerancePct,
    totalExpenseCents,
    usesCustomTargets,
    completedConsistentMonths,
    daysConsistentOnTargets,
    has90DaysConsistentData,
    hasAllocationVariance,
    prompt90PointAdjustmentReview,
    outOfAlignmentBuckets,
    buckets,
    // legacy helpers for previous-month-data UI
    varianceTolerance: tolerancePct,
    allocationsAligned: !hasAllocationVariance,
    bucketsLegacy: buckets.map((b) => ({
      bucketCode: b.bucketCode,
      slug:
        String(b.bucketCode).toLowerCase() === 'reserves'
          ? 'reserve'
          : String(b.bucketCode).toLowerCase(),
      name:
        b.bucketCode === 'RESERVES'
          ? 'Reserves'
          : String(b.bucketCode)
              .toLowerCase()
              .replace(/^\w/, (c) => c.toUpperCase()),
      targetPercentage: b.targetPct,
      actualSpendPercentage: b.actualPct,
      variancePoints: b.variancePct,
      spent: b.actualCents / 100,
      spentCents: b.actualCents,
      misaligned: b.bucketOutOfAlignment,
      isCustomTarget: b.isCustomTarget
    }))
  };
}

/**
 * @param {import('pg').Pool} pool
 * @param {{ userId: number, collectionMonth?: string, auditMonth?: string, tolerancePct?: number, varianceTolerance?: number }} args
 */
async function queryBucketAllocationAlignment(pool, args) {
  const userId = Number(args.userId);
  const collectionMonth = resolveCollectionMonth(args.collectionMonth, args.auditMonth);
  const tolerancePct = resolveTolerancePct(
    args.tolerancePct != null ? args.tolerancePct : args.varianceTolerance
  );

  if (!Number.isInteger(userId) || userId <= 0) {
    throw Object.assign(new Error('userId is required'), { statusCode: 400 });
  }
  if (!collectionMonth) {
    throw Object.assign(
      new Error(
        'Valid collectionMonth (e.g., "2026-11") or auditMonth (e.g., "2026-12") in YYYY-MM format is required.'
      ),
      { statusCode: 400 }
    );
  }

  const result = await pool.query(buildAlignmentSql(), [
    userId,
    collectionMonth,
    tolerancePct
  ]);
  return mapAlignmentResult(userId, collectionMonth, tolerancePct, result.rows || []);
}

function createGetBucketAllocationAlignmentHandler(pool) {
  return async function handleGetBucketAllocationAlignment(req, res) {
    const rawUserId =
      (req.user && req.user.id) != null
        ? req.user.id
        : req.query && req.query.userId != null
          ? req.query.userId
          : req.body && req.body.userId != null
            ? req.body.userId
            : req.userId != null
              ? req.userId
              : req.session && req.session.userId;

    const userId =
      typeof rawUserId === 'number'
        ? rawUserId
        : typeof rawUserId === 'string' && /^\d+$/.test(String(rawUserId).trim())
          ? Number(String(rawUserId).trim())
          : NaN;

    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ error: 'Authenticated user is required.' });
      return;
    }

    const collectionMonth = resolveCollectionMonth(
      (req.query && req.query.collectionMonth) || (req.body && req.body.collectionMonth),
      (req.query && req.query.auditMonth) || (req.body && req.body.auditMonth)
    );
    if (!collectionMonth) {
      res.status(400).json({
        error:
          'Valid collectionMonth (e.g., "2026-11") or auditMonth (e.g., "2026-12") in YYYY-MM format is required.'
      });
      return;
    }

    const tolerancePct = resolveTolerancePct(
      (req.query &&
        (req.query.tolerancePct != null ? req.query.tolerancePct : req.query.tolerance)) ||
        (req.body && req.body.tolerancePct)
    );

    try {
      const result = await pool.query(buildAlignmentSql(), [
        userId,
        collectionMonth,
        tolerancePct
      ]);
      const payload = mapAlignmentResult(
        userId,
        collectionMonth,
        tolerancePct,
        result.rows || []
      );
      res.status(200).json({
        ok: true,
        userId: payload.userId,
        collectionMonth: payload.collectionMonth,
        tolerancePct: payload.tolerancePct,
        totalExpenseCents: payload.totalExpenseCents,
        usesCustomTargets: payload.usesCustomTargets,
        completedConsistentMonths: payload.completedConsistentMonths,
        daysConsistentOnTargets: payload.daysConsistentOnTargets,
        has90DaysConsistentData: payload.has90DaysConsistentData,
        hasAllocationVariance: payload.hasAllocationVariance,
        prompt90PointAdjustmentReview: payload.prompt90PointAdjustmentReview,
        outOfAlignmentBuckets: payload.outOfAlignmentBuckets,
        buckets: payload.buckets
      });
    } catch (error) {
      console.error('Error evaluating bucket allocation alignment:', error);
      res.status(500).json({ error: 'Failed to evaluate bucket allocation alignment.' });
    }
  };
}

const createBucketAllocationAlignmentHandler = createGetBucketAllocationAlignmentHandler;

module.exports = {
  DEFAULT_TOLERANCE_PCT,
  DEFAULT_VARIANCE_TOLERANCE: DEFAULT_TOLERANCE_PCT,
  REQUIRED_CONSISTENT_MONTHS,
  REQUIRED_CONSISTENT_DAYS,
  resolveCollectionMonth,
  resolveTolerancePct,
  queryBucketAllocationAlignment,
  createGetBucketAllocationAlignmentHandler,
  createBucketAllocationAlignmentHandler
};
