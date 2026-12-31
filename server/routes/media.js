import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { destroyImage } from '../lib/storage.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

async function findAssetReferences(url) {
  if (!url) return [];
  const references = [];

  const [prodThumbsRes, prodGalleryRes, catsRes, bannersRes] = await Promise.all([
    query('SELECT id, name, status FROM products WHERE image_url = $1', [url]),
    query(
      `SELECT pi.product_id, p.id AS _p_id, p.name AS _p_name, p.status AS _p_status
       FROM product_images pi
       LEFT JOIN products p ON p.id = pi.product_id
       WHERE pi.url = $1`,
      [url]
    ),
    query('SELECT id, name, is_active FROM categories WHERE image_url = $1', [url]),
    query('SELECT id, title, is_active FROM banners WHERE image_url = $1', [url]),
  ]);

  const seenProdIds = new Set();
  for (const p of prodThumbsRes.rows || []) {
    seenProdIds.add(p.id);
    references.push({ type: 'product', id: p.id, label: p.name, status: p.status });
  }
  for (const pi of prodGalleryRes.rows || []) {
    if (pi._p_id && !seenProdIds.has(pi._p_id)) {
      seenProdIds.add(pi._p_id);
      references.push({ type: 'product', id: pi._p_id, label: pi._p_name, status: pi._p_status });
    }
  }
  for (const c of catsRes.rows || []) {
    references.push({ type: 'category', id: c.id, label: c.name, status: c.is_active ? 'active' : 'inactive' });
  }
  for (const b of bannersRes.rows || []) {
    references.push({ type: 'banner', id: b.id, label: b.title || 'Banner', status: b.is_active ? 'active' : 'inactive' });
  }

  return references;
}

// Paginated & searchable media library
router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { search, folder, page, limit } = req.query;
  const pageLimit = Math.min(Math.max(Number(limit) || 24, 1), 100);
  const pageNum = Math.max(Number(page) || 1, 1);
  const offset = (pageNum - 1) * pageLimit;

  const conditions = [];
  const params = [];

  if (folder && folder !== 'all') {
    params.push(folder);
    conditions.push(`folder = $${params.length}`);
  }
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const p = `$${params.length}`;
    conditions.push(`(original_filename ILIKE ${p} OR folder ILIKE ${p} OR uploaded_by ILIKE ${p})`);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const [dataRes, countRes] = await Promise.all([
      query(
        `SELECT * FROM media_assets ${whereSql} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageLimit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total FROM media_assets ${whereSql}`, params),
    ]);

    const data = dataRes.rows || [];
    const total = countRes.rows[0]?.total ?? data.length;
    res.json({ media: data, total, page: pageNum, limit: pageLimit });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get('/:id/references', requireAuth, requirePermission('products.view'), async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT id, url, original_filename FROM media_assets WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const asset = rows[0];
    if (!asset) return res.status(404).json({ error: 'Media asset not found' });

    const references = await findAssetReferences(asset.url);
    res.json({ asset, references });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const altText = req.body?.alt_text != null ? String(req.body.alt_text).trim() : null;
  try {
    const { rows } = await query(
      'UPDATE media_assets SET alt_text = $1 WHERE id = $2 RETURNING *',
      [altText || null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Media asset not found' });
    res.json({ asset: rows[0] });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// Remove an asset from the library AND from cloud storage (AWS S3 or legacy Cloudinary), blocking if actively referenced unless ?force=true
router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT id, url, public_id, original_filename FROM media_assets WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const asset = rows[0];
    if (!asset) return res.status(404).json({ error: 'Media asset not found' });

    const force = req.query.force === 'true';
    if (!force) {
      const references = await findAssetReferences(asset.url);
      if (references.length > 0) {
        return res.status(409).json({
          error: `This image is still used by ${references.length} item(s). Unlink it before deleting.`,
          code: 'MEDIA_IN_USE',
          references,
        });
      }
    }

    if (asset.public_id) {
      try {
        await destroyImage(asset.public_id, asset.url);
      } catch (err) {
        console.error('[media] Cloud storage destroy failed:', err.message);
      }
    }

    await query('DELETE FROM media_assets WHERE id = $1', [req.params.id]);

    logAudit({
      actorEmail: req.user.email,
      action: 'delete',
      entityType: 'media_asset',
      entityId: req.params.id,
      details: { filename: asset.original_filename, forced: force },
    });

    res.status(204).send();
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

export default router;
