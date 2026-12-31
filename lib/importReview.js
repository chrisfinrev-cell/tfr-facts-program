'use strict';

/**
 * Review-row edits for CSV import. Commit uses the edited values.
 */

function normalizeReviewType(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'income' || v === 'addition' || v === '+' || v === 'credit') return 'income';
  if (v === 'expense' || v === 'subtraction' || v === '-' || v === 'debit') return 'expense';
  return null;
}

function parseReviewAmount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.abs(value);
  }
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return NaN;
  const cleaned = raw.replace(/[$,\s]/g, '').replace(/[()]/g, '').replace(/^[+-]/, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Math.abs(n) : NaN;
}

function defaultReviewEdit(tx, fallbackCategoryId) {
  const type = normalizeReviewType(tx && tx.type);
  const categoryId =
    (tx && (tx.category_id || tx.suggested_category_id)) ||
    fallbackCategoryId ||
    null;
  return {
    date: (tx && tx.date) || '',
    description: (tx && tx.description) || '',
    type: type || '',
    category_id: Number(categoryId) || Number(fallbackCategoryId) || 0,
    amount: tx && tx.amount != null ? String(tx.amount) : ''
  };
}

function mergeReviewRow(tx, edit) {
  const base = defaultReviewEdit(tx || {});
  const next = { ...base, ...(edit || {}) };
  const type = normalizeReviewType(next.type);
  const amount = parseReviewAmount(next.amount);
  const categoryId = Number(next.category_id);
  return {
    date: String(next.date || '').trim(),
    description: String(next.description || '').trim() || 'Imported transaction',
    amount,
    type,
    category_id: Number.isInteger(categoryId) && categoryId >= 1 ? categoryId : null
  };
}

function rowIsIncluded(tx, idx, includeDuplicates) {
  if (!tx || !tx.is_duplicate) return true;
  return Boolean(includeDuplicates && includeDuplicates[idx]);
}

function buildCommitTransactions(rows, { edits, includeDuplicates } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const transactions = [];
  const missingDirection = [];
  const invalid = [];

  list.forEach((tx, idx) => {
    if (!rowIsIncluded(tx, idx, includeDuplicates)) return;
    const merged = mergeReviewRow(tx, edits && edits[idx]);
    if (!merged.type) {
      missingDirection.push(idx);
      return;
    }
    if (!merged.date) {
      invalid.push({ idx, reason: 'Date is required' });
      return;
    }
    if (!Number.isFinite(merged.amount) || merged.amount <= 0) {
      invalid.push({ idx, reason: 'Amount is required' });
      return;
    }
    transactions.push({
      date: merged.date,
      description: merged.description,
      amount: merged.amount,
      type: merged.type,
      category_id: merged.type === 'expense' ? merged.category_id : merged.category_id || null,
      subcategory: null,
      import_anyway: Boolean(tx && tx.is_duplicate)
    });
  });

  return {
    transactions,
    missingDirection,
    invalid,
    canCommit: missingDirection.length === 0 && invalid.length === 0 && transactions.length > 0
  };
}

module.exports = {
  buildCommitTransactions,
  defaultReviewEdit,
  mergeReviewRow,
  normalizeReviewType,
  parseReviewAmount,
  rowIsIncluded
};
