'use strict';

/**
 * Monthly audit completion — verification gate only.
 * Completing requires: UTC days 1–7, incomeConfirmed, zero uncategorized expenses.
 * allocationVarianceRecognized marks eligibility for 90-point adjustment review.
 *
 * Live schema: type / category_id / occurred_at / description / amount_cents;
 * collection_month is derived (no dedicated column).
 */

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

function isWithinFirstToSeventhUtc(date = new Date()) {
  const dayUtc = date.getUTCDate();
  return dayUtc >= 1 && dayUtc <= 7;
}

/**
 * @param {string} auditMonth YYYY-MM
 * @returns {string|null} previous calendar month YYYY-MM
 */
function deriveCollectionMonthFromAuditMonth(auditMonth) {
  if (typeof auditMonth !== 'string') return null;
  const match = YEAR_MONTH_REGEX.exec(auditMonth.trim());
  if (!match) return null;
  let year = Number(match[1]);
  let month = Number(match[2]) - 1;
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * @param {import('pg').Pool} pool
 * @param {() => Date} [nowProvider]
 * @param {{ afterComplete?: (ctx: object) => Promise<void> }} [options]
 *   Optional hook (e.g. persist affiliate heartbeat) — not used by unit tests.
 */
function createCompleteMonthlyAuditHandler(pool, nowProvider = () => new Date(), options = {}) {
  return async function postCompleteMonthlyAudit(req, res) {
    const rawUserId =
      (req.user && req.user.id) != null
        ? req.user.id
        : req.userId != null
          ? req.userId
          : req.session && req.session.userId != null
            ? req.session.userId
            : req.body && req.body.userId;
    const userId =
      typeof rawUserId === 'number'
        ? rawUserId
        : typeof rawUserId === 'string' && /^\d+$/.test(rawUserId.trim())
          ? Number(rawUserId.trim())
          : NaN;

    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ error: 'Authenticated user is required.' });
      return;
    }

    const body = req.body || {};
    const rawAuditMonth = typeof body.auditMonth === 'string' ? body.auditMonth.trim() : '';
    const collectionMonth = deriveCollectionMonthFromAuditMonth(rawAuditMonth);
    if (!collectionMonth) {
      res.status(400).json({
        error: 'Valid auditMonth in YYYY-MM format is required (e.g., "2026-12").'
      });
      return;
    }

    const nowUtc = nowProvider();
    const dayUtc = nowUtc.getUTCDate();
    if (!isWithinFirstToSeventhUtc(nowUtc)) {
      res.status(400).json({
        error:
          'Monthly audit completion is only allowed during the 1st through 7th of the month in UTC. Incomplete audits after the 7th (23:59 UTC) lock risk payout forfeiture and strike escalation.',
        auditMonth: rawAuditMonth,
        collectionMonth,
        auditWindowDayUtc: dayUtc
      });
      return;
    }

    if (body.incomeConfirmed !== true) {
      res.status(400).json({
        error: `Please confirm that income records for collection month ${collectionMonth} are accurate before completing the audit.`,
        auditMonth: rawAuditMonth,
        collectionMonth,
        incomeConfirmed: false
      });
      return;
    }

    try {
      const collectionMonthExpr = `TO_CHAR(COALESCE(transaction_date, (occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
      const expenseRes = await pool.query(
        `
        SELECT
          id,
          occurred_at::text AS occurred_at_utc,
          description AS merchant_name,
          description,
          amount_cents,
          ${collectionMonthExpr} AS collection_month
        FROM transactions
        WHERE user_id = $1::int
          AND ${collectionMonthExpr} = $2::text
          AND COALESCE(LOWER(TRIM(type)), 'expense') = 'expense'
          AND (
            (
              COALESCE(is_split, FALSE) = FALSE
              AND category_id IS NULL
            )
            OR (
              is_split = TRUE
              AND NOT EXISTS (
                SELECT 1 FROM transaction_allocations ta
                WHERE ta.transaction_id = transactions.id
                  AND (
                    ta.category_id IS NOT NULL
                    OR NULLIF(BTRIM(COALESCE(ta.bucket_slug, '')), '') IS NOT NULL
                  )
              )
            )
          )
        ORDER BY occurred_at ASC, id ASC
        `,
        [userId, collectionMonth]
      );

      const uncategorizedExpenses = (expenseRes.rows || []).map((row) => ({
        id: row.id,
        occurredAtUtc: new Date(row.occurred_at_utc).toISOString(),
        merchantName: row.merchant_name,
        description: row.description,
        amountCents: Number(row.amount_cents),
        collectionMonth: row.collection_month
      }));

      if (uncategorizedExpenses.length > 0) {
        res.status(400).json({
          error: `Audit cannot be completed until all ${uncategorizedExpenses.length} uncategorized expense item(s) in ${collectionMonth} are assigned to a bucket. Incomplete tasks risk payout forfeiture.`,
          auditMonth: rawAuditMonth,
          collectionMonth,
          incomeConfirmed: true,
          uncategorizedExpenseCount: uncategorizedExpenses.length,
          uncategorizedExpenses
        });
        return;
      }

      const allocationVarianceRecognized = body.allocationVarianceRecognized === true;
      const payload = {
        ok: true,
        userId,
        auditMonth: rawAuditMonth,
        collectionMonth,
        incomeConfirmed: true,
        uncategorizedExpenseCount: 0,
        uncategorizedExpenses: [],
        allocationVarianceRecognized,
        eligibleFor90PointAdjustmentReview: allocationVarianceRecognized,
        auditWindowDayUtc: dayUtc
      };

      if (typeof options.afterComplete === 'function') {
        await options.afterComplete({
          req,
          userId,
          auditMonth: rawAuditMonth,
          collectionMonth,
          allocationVarianceRecognized,
          dayUtc
        });
      }

      res.status(200).json(payload);
    } catch (error) {
      console.error('Error completing monthly audit:', error);
      res.status(500).json({ error: 'Failed to verify and complete monthly audit.' });
    }
  };
}

const FACTS_BUCKET_TARGETS = Object.freeze([
  { slug: 'necessities', name: 'Necessities', targetPct: 50, code: 'NECESSITIES' },
  { slug: 'velocity', name: 'Velocity', targetPct: 10, code: 'VELOCITY' },
  { slug: 'reserve', name: 'Reserves', targetPct: 10, code: 'RESERVES' },
  { slug: 'growth', name: 'Growth', targetPct: 10, code: 'GROWTH' },
  { slug: 'lifestyle', name: 'Lifestyle', targetPct: 10, code: 'LIFESTYLE' },
  { slug: 'legacy', name: 'Legacy', targetPct: 10, code: 'LEGACY' }
]);

const BUCKET_CODE_TO_SLUG = Object.freeze({
  NECESSITIES: 'necessities',
  VELOCITY: 'velocity',
  RESERVES: 'reserve',
  RESERVE: 'reserve',
  GROWTH: 'growth',
  LIFESTYLE: 'lifestyle',
  LEGACY: 'legacy'
});

const BUCKET_SLUG_ALIASES = Object.freeze({
  necessities: 'necessities',
  necessity: 'necessities',
  velocity: 'velocity',
  reserve: 'reserve',
  reserves: 'reserve',
  growth: 'growth',
  lifestyle: 'lifestyle',
  legacy: 'legacy'
});

function normalizeBucketSlug(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const asCode = BUCKET_CODE_TO_SLUG[trimmed.toUpperCase()];
  if (asCode) return asCode;
  return BUCKET_SLUG_ALIASES[trimmed.toLowerCase()] || null;
}

function normalizeBucketCode(raw) {
  const slug = normalizeBucketSlug(raw);
  if (!slug) return null;
  const row = FACTS_BUCKET_TARGETS.find((b) => b.slug === slug);
  return row ? row.code : null;
}

function parseTransactionIdList(body) {
  if (Array.isArray(body.transactionIds) || Array.isArray(body.transaction_ids)) {
    const raw = body.transactionIds || body.transaction_ids;
    return raw
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0);
  }
  const single = Number(body.transactionId || body.transaction_id);
  if (Number.isInteger(single) && single > 0) return [single];
  return [];
}

/**
 * Bulk-assign FACTS buckets to expenses in a collection month.
 * Adapts draft SQL (bucket_code / collection_month / entry_type) to live schema:
 *   bucket_code      → categories.slug / category_id
 *   collection_month → derived from transaction_date / occurred_at
 *   entry_type       → type
 *
 * @returns {{ updated: object[], remainingUncategorizedExpenses: number, bucketCode: string, bucketSlug: string }}
 */
async function assignExpensesToBucket(pool, { userId, collectionMonth, bucketCode, transactionIds }) {
  const bucketSlug = normalizeBucketSlug(bucketCode);
  const normalizedCode = normalizeBucketCode(bucketCode);
  if (!bucketSlug || !normalizedCode) {
    const err = new Error(
      'bucket_code must be one of: NECESSITIES, VELOCITY, RESERVES, GROWTH, LIFESTYLE, LEGACY.'
    );
    err.statusCode = 400;
    throw err;
  }
  if (!YEAR_MONTH_REGEX.test(String(collectionMonth || ''))) {
    const err = new Error('collection_month must be YYYY-MM.');
    err.statusCode = 400;
    throw err;
  }
  const ids = (transactionIds || []).filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) {
    const err = new Error('At least one expense transaction id is required.');
    err.statusCode = 400;
    throw err;
  }

  const collectionMonthExpr = `TO_CHAR(COALESCE(t.transaction_date, (t.occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
  const uncategorizedPred = `
    (
      (
        COALESCE(t.is_split, FALSE) = FALSE
        AND t.category_id IS NULL
      )
      OR (
        t.is_split = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM transaction_allocations ta
          WHERE ta.transaction_id = t.id
            AND (
              ta.category_id IS NOT NULL
              OR NULLIF(BTRIM(COALESCE(ta.bucket_slug, '')), '') IS NOT NULL
            )
        )
      )
    )
  `;

  // Params match operational contract:
  //   $1 user_id, $2 collection_month, $3 bucket_code, $4 expense transaction IDs
  const result = await pool.query(
    `
    WITH valid_bucket AS (
      SELECT
        c.id AS category_id,
        c.slug,
        c.name,
        UPPER(BTRIM($3::text)) AS bucket_code
      FROM categories c
      WHERE UPPER(BTRIM($3::text)) IN (
          'NECESSITIES', 'VELOCITY', 'RESERVES', 'GROWTH', 'LIFESTYLE', 'LEGACY'
        )
        AND LOWER(c.slug) = CASE UPPER(BTRIM($3::text))
          WHEN 'NECESSITIES' THEN 'necessities'
          WHEN 'VELOCITY' THEN 'velocity'
          WHEN 'RESERVES' THEN 'reserve'
          WHEN 'GROWTH' THEN 'growth'
          WHEN 'LIFESTYLE' THEN 'lifestyle'
          WHEN 'LEGACY' THEN 'legacy'
        END
      LIMIT 1
    ),
    cleared_splits AS (
      DELETE FROM transaction_allocations ta
      USING transactions t, valid_bucket vb
      WHERE ta.transaction_id = t.id
        AND t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
        AND t.id = ANY($4::bigint[])
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
      RETURNING ta.transaction_id
    ),
    updated_rows AS (
      UPDATE transactions t
      SET
        category_id = vb.category_id,
        is_split = FALSE
      FROM valid_bucket vb
      WHERE t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
        AND t.id = ANY($4::bigint[])
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
      RETURNING
        t.id,
        t.user_id,
        ${collectionMonthExpr} AS collection_month,
        vb.bucket_code,
        vb.slug AS bucket_slug,
        vb.name AS bucket_name,
        vb.category_id,
        t.amount_cents,
        NOW() AT TIME ZONE 'UTC' AS updated_at_utc
    ),
    remaining_unassigned AS (
      SELECT COUNT(*)::int AS remaining_uncategorized_expenses
      FROM transactions t
      WHERE t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
        AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
        AND ${uncategorizedPred}
    )
    SELECT
      ur.id,
      ur.user_id,
      ur.collection_month,
      ur.bucket_code,
      ur.bucket_slug,
      ur.bucket_name,
      ur.category_id,
      ur.amount_cents,
      ur.updated_at_utc,
      ru.remaining_uncategorized_expenses,
      (SELECT COUNT(*)::int FROM cleared_splits) AS cleared_split_rows
    FROM updated_rows ur
    CROSS JOIN remaining_unassigned ru
    ORDER BY ur.id ASC
    `,
    [userId, collectionMonth, normalizedCode, ids]
  );

  if (!result.rows.length) {
    // valid_bucket missing or no matching expenses
    const catCheck = await pool.query(
      `SELECT id FROM categories WHERE LOWER(slug) = $1 LIMIT 1`,
      [bucketSlug]
    );
    if (!catCheck.rows.length) {
      const err = new Error(`Bucket "${normalizedCode}" was not found in categories.`);
      err.statusCode = 404;
      throw err;
    }
    return {
      updated: [],
      remainingUncategorizedExpenses: null,
      bucketCode: normalizedCode,
      bucketSlug
    };
  }

  return {
    updated: result.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      collectionMonth: row.collection_month,
      bucketCode: row.bucket_code,
      bucketSlug: row.bucket_slug,
      bucketName: row.bucket_name,
      categoryId: row.category_id,
      amountCents: Number(row.amount_cents),
      updatedAtUtc: row.updated_at_utc
        ? new Date(row.updated_at_utc).toISOString()
        : null
    })),
    remainingUncategorizedExpenses: Number(
      result.rows[0].remaining_uncategorized_expenses
    ),
    bucketCode: normalizedCode,
    bucketSlug
  };
}

/** @deprecated Prefer createBatchAssignExpenseBucketsHandler from lib/batchAssignExpenseBuckets */
function createAssignAuditBucketHandler(pool) {
  const {
    createBatchAssignExpenseBucketsHandler
  } = require('./batchAssignExpenseBuckets');
  return createBatchAssignExpenseBucketsHandler(pool);
}

module.exports = {
  YEAR_MONTH_REGEX,
  FACTS_BUCKET_TARGETS,
  BUCKET_CODE_TO_SLUG,
  normalizeBucketSlug,
  normalizeBucketCode,
  assignExpensesToBucket,
  isWithinFirstToSeventhUtc,
  deriveCollectionMonthFromAuditMonth,
  createCompleteMonthlyAuditHandler,
  createAssignAuditBucketHandler
};
