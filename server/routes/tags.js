import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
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
  const { data, error } = await supabaseAdmin.from('tags').select('*').order('name', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ tags: data });
});

// Create a new tag (admin)
router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { name } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Tag name is required' });

  const trimmed = String(name).trim();
  const slug = slugifyTag(trimmed);

  const { data, error } = await supabaseAdmin.from('tags').insert({ name: trimmed, slug }).select().single();

  if (error) {
    if (error.code === '23505' || error.message.includes('duplicate')) {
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

  const { data: before } = await supabaseAdmin.from('tags').select('name, slug').eq('id', req.params.id).maybeSingle();
  if (!before) return res.status(404).json({ error: 'Tag not found' });

  const { data, error } = await supabaseAdmin
    .from('tags')
    .update({ name: trimmed, slug })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) {
    if (error.code === '23505' || error.message.includes('duplicate')) {
      return res.status(409).json({ error: 'Another tag with that name or slug already exists', code: 'DUPLICATE_TAG' });
    }
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'update',
    entityType: 'tag',
    entityId: data.id,
    details: { before, after: { name: data.name, slug: data.slug } },
  });

  res.json({ tag: data });
});

// Delete a tag (admin)
router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { data: before } = await supabaseAdmin.from('tags').select('name, slug').eq('id', req.params.id).maybeSingle();
  const { error } = await supabaseAdmin.from('tags').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'tag',
    entityId: req.params.id,
    details: before || null,
  });

  res.status(204).send();
});

export default router;
