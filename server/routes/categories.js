import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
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
  const { data, error } = await supabaseAdmin
    .from('categories')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ categories: data });
});

router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const payload = pickCategoryFields(req.body);
  if (!payload.name || !payload.slug) {
    return res.status(400).json({ error: 'Category name and slug are required' });
  }

  const { data, error } = await supabaseAdmin.from('categories').insert(payload).select().single();

  if (error) {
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

  const { data, error } = await supabaseAdmin
    .from('categories')
    .update({ ...payload, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) {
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
  const { data: before } = await supabaseAdmin.from('categories').select('name').eq('id', req.params.id).maybeSingle();
  const { error } = await supabaseAdmin.from('categories').delete().eq('id', req.params.id);

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'category',
    entityId: req.params.id,
    details: { name: before?.name },
  });

  res.status(204).send();
});

export default router;
