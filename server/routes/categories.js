import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const ALLOWED_FIELDS = [
  'name',
  'slug',
  'parent_id',
  'description',
  'image_url',
  'sort_order',
  'is_active',
  'seo_title',
  'seo_description',
];

function pickCategoryFields(body) {
  const out = {};
  for (const key of ALLOWED_FIELDS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (typeof out.name === 'string') out.name = out.name.trim();
  if (typeof out.slug === 'string') out.slug = out.slug.trim().toLowerCase();
  if (out.parent_id === '') out.parent_id = null;
  if (out.sort_order !== undefined) out.sort_order = Number(out.sort_order) || 0;
  if (out.is_active !== undefined) out.is_active = Boolean(out.is_active);
  if (out.seo_title !== undefined) out.seo_title = out.seo_title ? String(out.seo_title).trim() : null;
  if (out.seo_description !== undefined) {
    out.seo_description = out.seo_description ? String(out.seo_description).trim() : null;
  }
  return out;
}

router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM categories ORDER BY sort_order ASC, name ASC');
    res.json({ categories: rows });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const payload = pickCategoryFields(req.body);
  if (!payload.name || !payload.slug) {
    return res.status(400).json({ error: 'Category name and slug are required' });
  }

  let data;
  try {
    const entries = Object.entries(payload);
    const cols = entries.map(([col]) => `"${col}"`).join(', ');
    const placeholders = entries.map((_, idx) => `$${idx + 1}`).join(', ');
    const values = entries.map(([, val]) => val);
    const { rows } = await query(
      `INSERT INTO categories (${cols}) VALUES (${placeholders}) RETURNING *`,
      values
    );
    data = rows[0];
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: `Category slug "${payload.slug}" already exists`, code: 'DUPLICATE_SLUG' });
    }
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'create',
    entityType: 'category',
    entityId: data.id,
    details: { name: data.name, slug: data.slug, parent_id: data.parent_id },
  });

  res.status(201).json({ category: data });
});

router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const payload = pickCategoryFields(req.body);

  if (payload.parent_id && payload.parent_id === req.params.id) {
    return res.status(400).json({ error: 'A category cannot be its own parent' });
  }

  let data;
  try {
    const patch = { ...payload, updated_at: new Date().toISOString() };
    const entries = Object.entries(patch);
    const setClauses = entries.map(([col], idx) => `"${col}" = $${idx + 1}`).join(', ');
    const values = [...entries.map(([, val]) => val), req.params.id];
    const { rows } = await query(
      `UPDATE categories SET ${setClauses} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (!rows[0]) return res.status(404).json({ error: 'Category not found' });
    data = rows[0];
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: `Category slug "${payload.slug}" already exists`, code: 'DUPLICATE_SLUG' });
    }
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'update',
    entityType: 'category',
    entityId: data.id,
    details: { name: data.name, is_active: data.is_active, sort_order: data.sort_order },
  });

  res.json({ category: data });
});

router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  try {
    const beforeRes = await query('SELECT name FROM categories WHERE id = $1 LIMIT 1', [req.params.id]);
    const before = beforeRes.rows[0] ?? null;
    await query('DELETE FROM categories WHERE id = $1', [req.params.id]);

    logAudit({
      actorEmail: req.user.email,
      action: 'delete',
      entityType: 'category',
      entityId: req.params.id,
      details: { name: before?.name },
    });

    res.status(204).send();
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

export default router;
