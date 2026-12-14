import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const VALID_MODERATION_STATUSES = ['pending', 'approved', 'rejected', 'reported'];

// List reviews with optional ?product_id=, ?status=, ?rating=, ?verified=, ?search=
router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { product_id, status, rating, verified, search } = req.query;

  let query = supabaseAdmin
    .from('product_reviews')
    .select('*, product:products(id, name, slug, image_url)')
    .order('created_at', { ascending: false });

  if (product_id) query = query.eq('product_id', product_id);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  const normalized = (data || []).map((r) => ({
    ...r,
    moderation_status: r.moderation_status || (r.is_published ? 'approved' : 'pending'),
    verified_purchase: Boolean(r.verified_purchase),
  }));

  const counts = { all: normalized.length, pending: 0, approved: 0, rejected: 0, reported: 0 };
  const fitMap = new Map();
  for (const r of normalized) {
    if (counts[r.moderation_status] !== undefined) counts[r.moderation_status] += 1;
    if (r.product_id && r.fit_feedback) {
      if (!fitMap.has(r.product_id)) {
        fitMap.set(r.product_id, {
          product_id: r.product_id,
          product_name: r.product?.name || '—',
          runs_small: 0,
          true_to_size: 0,
          runs_large: 0,
          total: 0,
        });
      }
      const entry = fitMap.get(r.product_id);
      if (entry[r.fit_feedback] !== undefined) {
        entry[r.fit_feedback] += 1;
        entry.total += 1;
      }
    }
  }

  let filtered = normalized;
  if (status && VALID_MODERATION_STATUSES.includes(status)) {
    filtered = filtered.filter((r) => r.moderation_status === status);
  }
  if (rating && Number(rating) >= 1 && Number(rating) <= 5) {
    filtered = filtered.filter((r) => Number(r.rating) === Number(rating));
  }
  if (verified === 'true') {
    filtered = filtered.filter((r) => r.verified_purchase);
  }
  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        (r.author_name || '').toLowerCase().includes(q) ||
        (r.title || '').toLowerCase().includes(q) ||
        (r.body || '').toLowerCase().includes(q) ||
        (r.product?.name || '').toLowerCase().includes(q)
    );
  }

  res.json({ reviews: filtered, counts, fit_trends: Array.from(fitMap.values()) });
});

router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { product_id, author_name, rating, title, body, is_published, moderation_status, rejection_reason, fit_feedback } =
    req.body;
  const numRating = Number(rating);

  if (!product_id || !author_name?.trim() || !Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
    return res.status(400).json({ error: 'product_id, author_name and integer rating (1–5) are required' });
  }

  const modStatus =
    moderation_status && VALID_MODERATION_STATUSES.includes(moderation_status)
      ? moderation_status
      : is_published === false
        ? 'pending'
        : 'approved';

  const { data, error } = await supabaseAdmin
    .from('product_reviews')
    .insert({
      product_id,
      author_name: author_name.trim(),
      rating: numRating,
      title: title ? String(title).trim() : null,
      body: body ? String(body).trim() : null,
      is_published: modStatus === 'approved',
      moderation_status: modStatus,
      rejection_reason: rejection_reason ? String(rejection_reason).trim() : null,
      fit_feedback: fit_feedback || null,
      moderated_by: req.user.email,
      moderated_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ review: data });
});

router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { author_name, rating, title, body, is_published, moderation_status, rejection_reason, fit_feedback } = req.body;
  const patch = {};

  if (author_name !== undefined) {
    if (!String(author_name).trim()) return res.status(400).json({ error: 'author_name cannot be empty' });
    patch.author_name = String(author_name).trim();
  }
  if (rating !== undefined) {
    const numRating = Number(rating);
    if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ error: 'rating must be an integer between 1 and 5' });
    }
    patch.rating = numRating;
  }
  if (title !== undefined) patch.title = title ? String(title).trim() : null;
  if (body !== undefined) patch.body = body ? String(body).trim() : null;
  if (rejection_reason !== undefined) patch.rejection_reason = rejection_reason ? String(rejection_reason).trim() : null;
  if (fit_feedback !== undefined) patch.fit_feedback = fit_feedback || null;

  if (moderation_status !== undefined) {
    if (!VALID_MODERATION_STATUSES.includes(moderation_status)) {
      return res.status(400).json({ error: 'moderation_status must be pending, approved, rejected, or reported' });
    }
    patch.moderation_status = moderation_status;
    patch.is_published = moderation_status === 'approved';
    patch.moderated_by = req.user.email;
    patch.moderated_at = new Date().toISOString();
  } else if (is_published !== undefined) {
    patch.is_published = Boolean(is_published);
    patch.moderation_status = patch.is_published ? 'approved' : 'rejected';
    patch.moderated_by = req.user.email;
    patch.moderated_at = new Date().toISOString();
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'No valid review fields provided' });
  }

  const { data, error } = await supabaseAdmin
    .from('product_reviews')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'moderate_review',
    entityType: 'product_review',
    entityId: req.params.id,
    details: patch,
  });

  res.json({ review: data });
});

router.post('/bulk', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { ids, moderation_status } = req.body;
  if (!Array.isArray(ids) || ids.length === 0 || !VALID_MODERATION_STATUSES.includes(moderation_status)) {
    return res.status(400).json({ error: 'ids array and valid moderation_status are required' });
  }

  const { error } = await supabaseAdmin
    .from('product_reviews')
    .update({
      moderation_status,
      is_published: moderation_status === 'approved',
      moderated_by: req.user.email,
      moderated_at: new Date().toISOString(),
    })
    .in('id', ids);

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'bulk_moderate_reviews',
    entityType: 'product_review',
    entityId: null,
    details: { count: ids.length, moderation_status },
  });

  res.json({ updated: ids.length, moderation_status });
});

router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { error } = await supabaseAdmin.from('product_reviews').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'product_review',
    entityId: req.params.id,
  });

  res.status(204).send();
});

export default router;
