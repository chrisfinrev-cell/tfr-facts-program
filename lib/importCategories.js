'use strict';

/**
 * Resolve FACTS buckets from the live categories table (id, slug, or name).
 * Import never falls back to hardcoded 1–6 ids that can disagree with the seed.
 */

const FACTS_BUCKET_SLUGS = [
  'necessities',
  'reserve',
  'velocity',
  'growth',
  'lifestyle',
  'legacy'
];

const SLUG_ALIASES = {
  necessities: ['necessities', 'nec', 'fixed-expenses', 'fixed_expenses', 'fixed'],
  reserve: ['reserve', 'save', 'future-expenses', 'future_expenses'],
  velocity: ['velocity'],
  lifestyle: ['lifestyle', 'fun'],
  growth: ['growth', 'ff', 'financial-freedom', 'financial_freedom'],
  legacy: ['legacy']
};

function canonicalSlug(value) {
  const key = String(value || '').trim().toLowerCase();
  if (!key) return null;
  for (const slug of FACTS_BUCKET_SLUGS) {
    if (slug === key) return slug;
    if ((SLUG_ALIASES[slug] || []).indexOf(key) !== -1) return slug;
  }
  return null;
}

async function loadImportCategories(db) {
  let rows = [];
  try {
    const res = await db.query(
      `SELECT id, slug, name
         FROM categories
        ORDER BY COALESCE(sort_order, id), id`
    );
    rows = res.rows || [];
  } catch (_err) {
    const res = await db.query('SELECT id, slug, name FROM categories ORDER BY id');
    rows = res.rows || [];
  }
  return rows.map((row) => ({
    id: Number(row.id),
    slug: row.slug || '',
    name: row.name || ''
  }));
}

function findCategory(categories, ref) {
  const list = Array.isArray(categories) ? categories : [];
  if (ref == null || ref === '') return null;
  const raw = String(ref).trim();
  const asInt = parseInt(raw, 10);
  if (Number.isFinite(asInt) && String(asInt) === raw) {
    const byId = list.find((c) => Number(c.id) === asInt);
    if (byId) return byId;
  }
  const key = raw.toLowerCase();
  const bySlug = list.find((c) => String(c.slug || '').toLowerCase() === key);
  if (bySlug) return bySlug;
  const byName = list.find((c) => String(c.name || '').toLowerCase() === key);
  if (byName) return byName;
  const canon = canonicalSlug(raw);
  if (canon) {
    const aliases = SLUG_ALIASES[canon] || [canon];
    return (
      list.find((c) => aliases.indexOf(String(c.slug || '').toLowerCase()) !== -1) ||
      list.find((c) => canonicalSlug(c.slug) === canon) ||
      list.find((c) => canonicalSlug(c.name) === canon) ||
      null
    );
  }
  return null;
}

function categoryIdBySlug(categories, slug) {
  const found = findCategory(categories, slug);
  return found ? found.id : null;
}

function categoryNameMap(categories) {
  const map = {};
  (categories || []).forEach((c) => {
    if (c && c.id != null) map[c.id] = c.name;
  });
  return map;
}

async function resolveImportCategory(db, ref, categories) {
  const list = categories || (await loadImportCategories(db));
  const found = findCategory(list, ref);
  return found ? found.id : null;
}

module.exports = {
  FACTS_BUCKET_SLUGS,
  canonicalSlug,
  loadImportCategories,
  findCategory,
  categoryIdBySlug,
  categoryNameMap,
  resolveImportCategory
};
