import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { destroyImage, isConfigured } from '../lib/cloudinary.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

async function findAssetReferences(url) {
  if (!url) return [];
  const references = [];

  const [
    { data: prodThumbs },
    { data: prodGallery },
    { data: cats },
    { data: banners },
  ] = await Promise.all([
    supabaseAdmin.from('products').select('id, name, status').eq('image_url', url),
    supabaseAdmin.from('product_images').select('product_id, product:products(id, name, status)').eq('url', url),
    supabaseAdmin.from('categories').select('id, name, is_active').eq('image_url', url),
    supabaseAdmin.from('banners').select('id, title, is_active').eq('image_url', url),
  ]);

  const seenProdIds = new Set();
  for (const p of prodThumbs || []) {
    seenProdIds.add(p.id);
    references.push({ type: 'product', id: p.id, label: p.name, status: p.status });
  }
  for (const pi of prodGallery || []) {
    if (pi.product && !seenProdIds.has(pi.product.id)) {
      seenProdIds.add(pi.product.id);
      references.push({ type: 'product', id: pi.product.id, label: pi.product.name, status: pi.product.status });
    }
  }
  for (const c of cats || []) {
    references.push({ type: 'category', id: c.id, label: c.name, status: c.is_active ? 'active' : 'inactive' });
  }
  for (const b of banners || []) {
    references.push({ type: 'banner', id: b.id, label: b.title || 'Banner', status: b.is_active ? 'active' : 'inactive' });
  }

  return references;
}

// Paginated & searchable media library
router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { search, folder, page, limit } = req.query;
  const pageLimit = Math.min(Math.max(Number(limit) || 24, 1), 100);
  const pageNum = Math.max(Number(page) || 1, 1);
  const from = (pageNum - 1) * pageLimit;
  const to = from + pageLimit - 1;

  let query = supabaseAdmin
    .from('media_assets')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (folder && folder !== 'all') {
    query = query.eq('folder', folder);
  }
  if (search && String(search).trim()) {
    const term = `%${String(search).trim()}%`;
    query = query.or(`original_filename.ilike.${term},folder.ilike.${term},uploaded_by.ilike.${term}`);
  }

  query = query.range(from, to);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  res.json({ media: data || [], total: count ?? (data || []).length, page: pageNum, limit: pageLimit });
});

router.get('/:id/references', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { data: asset, error } = await supabaseAdmin
    .from('media_assets')
    .select('id, url, original_filename')
    .eq('id', req.params.id)
    .single();
  if (error || !asset) return res.status(404).json({ error: 'Media asset not found' });

  const references = await findAssetReferences(asset.url);
  res.json({ asset, references });
});

router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const altText = req.body?.alt_text != null ? String(req.body.alt_text).trim() : null;
  const { data, error } = await supabaseAdmin
    .from('media_assets')
    .update({ alt_text: altText || null })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ asset: data });
});

// Remove an asset from the library AND from Cloudinary storage, blocking if actively referenced unless ?force=true
router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { data: asset, error: fetchErr } = await supabaseAdmin
    .from('media_assets')
    .select('id, url, public_id, original_filename')
    .eq('id', req.params.id)
    .single();

  if (fetchErr || !asset) return res.status(404).json({ error: 'Media asset not found' });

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

  if (asset.public_id && isConfigured()) {
    try {
      await destroyImage(asset.public_id);
    } catch (err) {
      console.error('[media] Cloudinary destroy failed:', err.message);
    }
  }

  const { error } = await supabaseAdmin.from('media_assets').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'media_asset',
    entityId: req.params.id,
    details: { filename: asset.original_filename, forced: force },
  });

  res.status(204).send();
});

export default router;
