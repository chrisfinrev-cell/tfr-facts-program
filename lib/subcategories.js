'use strict';

/**
 * System + per-user expense subcategories (Rent, Electric, Water, …).
 * transactions.subcategory stores the name as text; this table is the pick-list.
 */

const DEFAULT_SUBCATEGORIES_BY_SLUG = {
  necessities: [
    'Rent / Mortgage',
    'Groceries',
    'Electric',
    'Water',
    'Gas (utility)',
    'Internet',
    'Phone',
    'Car payment',
    'Car insurance',
    'Auto fuel',
    'Health insurance',
    'Healthcare / medical',
    'Transit',
    'Trash / sewer',
    'Childcare'
  ],
  reserve: [
    'Emergency fund',
    'Buffer transfer',
    'Insurance deductible reserve'
  ],
  velocity: [
    'Debt payment',
    'Business ops',
    'Inventory',
    'Contractor / vendor',
    'Shipping / logistics'
  ],
  growth: [
    'Taxable brokerage',
    'Traditional 401(k)',
    'Roth 401(k)',
    'Traditional IRA',
    'Roth IRA',
    'SEP IRA',
    'Solo 401(k)',
    'HSA (invested)',
    '529 education plan',
    'Index fund / ETF',
    'Mutual fund',
    'Bonds / Treasuries',
    'REIT / real estate',
    'Annuity',
    'Pension contribution',
    'Business equity / ownership'
  ],
  lifestyle: [
    'Dining out',
    'Entertainment',
    'Subscriptions',
    'Shopping',
    'Travel',
    'Hobbies',
    'Personal care'
  ],
  legacy: [
    'Charity / giving',
    'Family support',
    'Estate / trust',
    'Life insurance',
    'Education gift'
  ]
};

async function ensureSubcategoriesSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS subcategories (
      id SERIAL PRIMARY KEY,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      name VARCHAR(120) NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS subcategories_system_unique
      ON subcategories (category_id, lower(name))
      WHERE user_id IS NULL
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS subcategories_user_unique
      ON subcategories (user_id, category_id, lower(name))
      WHERE user_id IS NOT NULL
  `);

  const cats = await db.query(
    `SELECT id, slug FROM categories
      WHERE LOWER(slug) = ANY($1::text[])`,
    [Object.keys(DEFAULT_SUBCATEGORIES_BY_SLUG)]
  );
  for (const cat of cats.rows) {
    const slug = String(cat.slug || '').toLowerCase();
    const names = DEFAULT_SUBCATEGORIES_BY_SLUG[slug] || [];
    for (const name of names) {
      await db.query(
        `INSERT INTO subcategories (category_id, name, user_id)
         SELECT $1, $2::varchar(120), NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM subcategories
            WHERE category_id = $1
              AND user_id IS NULL
              AND lower(name) = lower($2::text)
         )`,
        [cat.id, name]
      );
    }
  }
}

async function resolveCategoryId(db, categoryRef) {
  if (categoryRef == null || categoryRef === '') return null;
  const asNum = parseInt(categoryRef, 10);
  if (Number.isFinite(asNum) && String(asNum) === String(categoryRef).trim()) {
    return asNum;
  }
  const key = String(categoryRef).trim().toLowerCase();
  const bySlug = await db.query(
    'SELECT id FROM categories WHERE LOWER(slug) = $1 LIMIT 1',
    [key]
  );
  if (bySlug.rows[0]) return bySlug.rows[0].id;
  const byName = await db.query(
    'SELECT id FROM categories WHERE LOWER(name) = $1 LIMIT 1',
    [key]
  );
  return byName.rows[0] ? byName.rows[0].id : null;
}

async function listSubcategories(db, userId, categoryRef) {
  await ensureSubcategoriesSchema(db);
  const params = [userId];
  let sql =
    `SELECT s.id, s.category_id, s.name, s.user_id, c.slug AS category_slug, c.name AS category_name
       FROM subcategories s
       JOIN categories c ON c.id = s.category_id
      WHERE (s.user_id = $1 OR s.user_id IS NULL)`;
  if (categoryRef != null && categoryRef !== '') {
    const categoryId = await resolveCategoryId(db, categoryRef);
    if (!categoryId) return [];
    params.push(categoryId);
    sql += ` AND s.category_id = $${params.length}`;
  }
  sql += ' ORDER BY c.sort_order NULLS LAST, c.id, s.name';
  const { rows } = await db.query(sql, params);
  return rows;
}

module.exports = {
  DEFAULT_SUBCATEGORIES_BY_SLUG,
  ensureSubcategoriesSchema,
  resolveCategoryId,
  listSubcategories
};
