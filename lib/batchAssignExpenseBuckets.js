'use strict';

/**
 * Batch-assign FACTS expense buckets for monthly audit.
 *
 * Operational SQL uses 4 bind params on UPDATE:
 *   $1 user_id, $2 collection_month, $3 bucket_code, $4 transaction id array
 *
 * Live Neon maps bucket_code → categories.slug → category_id
 * (no bucket_code / collection_month / entry_type columns).
 */

const FACTS_BUCKET_CODES = Object.freeze([
  'NECESSITIES',
  'VELOCITY',
  'RESERVES',
  'GROWTH',
  'LIFESTYLE',
  'LEGACY'
]);

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const VALID_BUCKET_SET = new Set(FACTS_BUCKET_CODES);

/**
 * @param {unknown} raw
 * @returns {typeof FACTS_BUCKET_CODES[number]|null}
 */
function normalizeBucketCode(raw) {
  if (typeof raw !== 'string') return null;
  let normalized = raw.trim().toUpperCase();
  if (normalized === 'RESERVE') normalized = 'RESERVES';
  return VALID_BUCKET_SET.has(normalized) ? normalized : null;
}

/**
 * @param {unknown} rawIds
 * @returns {number[]}
 */
function normalizeTransactionIds(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const unique = new Set();
  for (const item of rawIds) {
    const parsed =
      typeof item === 'number'
        ? item
        : typeof item === 'string' && /^\d+$/.test(item.trim())
          ? Number(item.trim())
          : NaN;
    if (Number.isInteger(parsed) && parsed > 0) unique.add(parsed);
  }
  return Array.from(unique);
}

function collectionMonthExpr(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `TO_CHAR(COALESCE(${p}transaction_date, (${p}occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
}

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

/**
 * @param {import('pg').Pool} pool
 */
function createBatchAssignExpenseBucketsHandler(pool) {
  return async function postBatchAssignExpenseBuckets(req, res) {
    const rawUserId =
      (req.user && req.user.id) != null
        ? req.user.id
        : req.body && req.body.userId != null
          ? req.body.userId
          : req.userId != null
            ? req.userId
            : req.session && req.session.userId != null
              ? req.session.userId
              : null;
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

    const body = req.body || {};
    const collectionMonth =
      typeof body.collectionMonth === 'string' &&
      YEAR_MONTH_REGEX.test(body.collectionMonth.trim())
        ? body.collectionMonth.trim()
        : null;
    if (!collectionMonth) {
      res.status(400).json({
        error: 'Valid collectionMonth in YYYY-MM format is required (e.g., "2026-11").'
      });
      return;
    }

    const bucketCode = normalizeBucketCode(body.bucketCode);
    if (!bucketCode) {
      res.status(400).json({
        error:
          'Valid bucketCode is required: NECESSITIES, VELOCITY, RESERVES, GROWTH, LIFESTYLE, or LEGACY.'
      });
      return;
    }

    const transactionIds = normalizeTransactionIds(body.transactionIds);
    if (transactionIds.length === 0) {
      res.status(400).json({
        error: 'Select at least one valid expense transaction ID to assign to a bucket.'
      });
      return;
    }

    const monthExpr = collectionMonthExpr('t');

    try {
      // Single data-modifying statement (call #1) with operational 4-param bind order.
      // Clears split rows, maps bucket_code → category_id, updates expenses.
      const updateRes = await pool.query(
        `
        WITH valid_bucket AS (
          SELECT
            c.id AS category_id,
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
            AND ${monthExpr} = $2::text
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
            AND ${monthExpr} = $2::text
            AND t.id = ANY($4::bigint[])
            AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
          RETURNING
            t.id,
            ${monthExpr} AS collection_month,
            vb.bucket_code,
            t.amount_cents
        )
        SELECT
          id,
          collection_month,
          bucket_code,
          amount_cents
        FROM updated_rows
        ORDER BY id ASC
        `,
        [userId, collectionMonth, bucketCode, transactionIds]
      );

      const remainingRes = await pool.query(
        `
        SELECT COUNT(*)::int AS remaining_count
        FROM transactions t
        WHERE t.user_id = $1::int
          AND ${monthExpr} = $2::text
          AND COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense'
          AND ${uncategorizedExpensePredicate('t')}
        `,
        [userId, collectionMonth]
      );

      const updatedTransactions = (updateRes.rows || []).map((row) => ({
        id: Number(row.id),
        collectionMonth: row.collection_month,
        bucketCode: row.bucket_code,
        amountCents: Number(row.amount_cents)
      }));
      const remainingUncategorizedExpenseCount = Number(
        remainingRes.rows[0] && remainingRes.rows[0].remaining_count != null
          ? remainingRes.rows[0].remaining_count
          : 0
      );

      res.status(200).json({
        ok: true,
        userId,
        collectionMonth,
        bucketCode,
        updatedCount: updatedTransactions.length,
        updatedTransactions,
        remainingUncategorizedExpenseCount,
        canCompleteExpensesTask: remainingUncategorizedExpenseCount === 0
      });
    } catch (error) {
      console.error('Error batch-assigning expense buckets:', error);
      res.status(500).json({ error: 'Failed to update expense bucket assignments.' });
    }
  };
}

module.exports = {
  FACTS_BUCKET_CODES,
  YEAR_MONTH_REGEX,
  normalizeBucketCode,
  normalizeTransactionIds,
  createBatchAssignExpenseBucketsHandler
};
