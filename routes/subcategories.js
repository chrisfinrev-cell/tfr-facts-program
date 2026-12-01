'use strict';

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth } = require('./auth');
const {
  ensureSubcategoriesSchema,
  resolveCategoryId,
  listSubcategories
} = require('../lib/subcategories');

const router = express.Router();

router.get('/', requireAuth, async (req, res) => {
  try {
    const categoryRef = req.query.category_id || req.query.bucket || req.query.slug || null;
    const rows = await listSubcategories(pool, req.userId, categoryRef);
    res.json(rows);
  } catch (err) {
    console.error('GET /api/subcategories error:', err.message);
    res.status(500).json({ error: 'Failed to fetch subcategories' });
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    await ensureSubcategoriesSchema(pool);
    const name = String((req.body && req.body.name) || '').trim();
    const categoryRef =
      (req.body && (req.body.category_id || req.body.bucket || req.body.slug)) || null;

    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }
    const categoryId = await resolveCategoryId(pool, categoryRef);
    if (!categoryId) {
      return res.status(400).json({ error: 'category_id or bucket is required' });
    }

    const existing = await pool.query(
      `SELECT id, category_id, name, user_id FROM subcategories
        WHERE category_id = $1
          AND lower(name) = lower($2)
          AND (user_id = $3 OR user_id IS NULL)
        ORDER BY user_id NULLS LAST
        LIMIT 1`,
      [categoryId, name, req.userId]
    );
    if (existing.rows[0]) {
      return res.status(200).json(existing.rows[0]);
    }

    const result = await pool.query(
      `INSERT INTO subcategories (category_id, name, user_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [categoryId, name, req.userId]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('POST /api/subcategories error:', err.message);
    res.status(500).json({ error: 'Failed to create subcategory' });
  }
});

router.put('/:id', requireAuth, async (req, res) => {
  try {
    await ensureSubcategoriesSchema(pool);
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }
    const result = await pool.query(
      `UPDATE subcategories SET name = $1, updated_at = NOW()
       WHERE id = $2 AND user_id = $3
       RETURNING *`,
      [name, parseInt(req.params.id, 10), req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Subcategory not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('PUT /api/subcategories error:', err.message);
    res.status(500).json({ error: 'Failed to update subcategory' });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    await ensureSubcategoriesSchema(pool);
    const result = await pool.query(
      'DELETE FROM subcategories WHERE id = $1 AND user_id = $2 RETURNING *',
      [parseInt(req.params.id, 10), req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Subcategory not found' });
    }
    res.json({ deleted: result.rows[0] });
  } catch (err) {
    console.error('DELETE /api/subcategories error:', err.message);
    res.status(500).json({ error: 'Failed to delete subcategory' });
  }
});

module.exports = { router };
