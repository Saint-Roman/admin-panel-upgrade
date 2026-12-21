import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

function slugifyTag(name) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// List all tags (admin)
router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM tags ORDER BY name ASC');
    res.json({ tags: rows });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Create a new tag (admin)
router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { name } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Tag name is required' });

  const trimmed = String(name).trim();
  const slug = slugifyTag(trimmed);

  let data;
  try {
    const { rows } = await query(
      'INSERT INTO tags (name, slug) VALUES ($1, $2) RETURNING *',
      [trimmed, slug]
    );
    data = rows[0];
  } catch (error) {
    if (error.code === '23505' || error.message?.includes('duplicate')) {
      return res.status(409).json({ error: 'Tag already exists', code: 'DUPLICATE_TAG' });
    }
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'create',
    entityType: 'tag',
    entityId: data.id,
    details: { name: data.name, slug: data.slug },
  });

  res.status(201).json({ tag: data });
});

// Rename a tag (admin)
router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { name } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Tag name is required' });

  const trimmed = String(name).trim();
  const slug = slugifyTag(trimmed);

  try {
    const beforeRes = await query('SELECT name, slug FROM tags WHERE id = $1 LIMIT 1', [req.params.id]);
    const before = beforeRes.rows[0] ?? null;
    if (!before) return res.status(404).json({ error: 'Tag not found' });

    const { rows } = await query(
      'UPDATE tags SET name = $1, slug = $2 WHERE id = $3 RETURNING *',
      [trimmed, slug, req.params.id]
    );
    const data = rows[0];

    logAudit({
      actorEmail: req.user.email,
      action: 'update',
      entityType: 'tag',
      entityId: data.id,
      details: { before, after: { name: data.name, slug: data.slug } },
    });

    res.json({ tag: data });
  } catch (error) {
    if (error.code === '23505' || error.message?.includes('duplicate')) {
      return res.status(409).json({ error: 'Another tag with that name or slug already exists', code: 'DUPLICATE_TAG' });
    }
    return res.status(400).json({ error: error.message });
  }
});

// Delete a tag (admin)
router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  try {
    const beforeRes = await query('SELECT name, slug FROM tags WHERE id = $1 LIMIT 1', [req.params.id]);
    const before = beforeRes.rows[0] ?? null;
    await query('DELETE FROM tags WHERE id = $1', [req.params.id]);

    logAudit({
      actorEmail: req.user.email,
      action: 'delete',
      entityType: 'tag',
      entityId: req.params.id,
      details: before || null,
    });

    res.status(204).send();
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

export default router;
