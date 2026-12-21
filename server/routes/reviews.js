import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const VALID_MODERATION_STATUSES = ['pending', 'approved', 'rejected', 'reported'];

// List reviews with optional ?product_id=, ?status=, ?rating=, ?verified=, ?search=
router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { product_id, status, rating, verified, search } = req.query;

  let data;
  try {
    const params = [];
    let whereSql = '';
    if (product_id) {
      params.push(product_id);
      whereSql = 'WHERE r.product_id = $1';
    }
    const { rows } = await query(
      `SELECT r.*,
              p.id AS _p_id, p.name AS _p_name, p.slug AS _p_slug, p.image_url AS _p_image_url
       FROM product_reviews r
       LEFT JOIN products p ON p.id = r.product_id
       ${whereSql}
       ORDER BY r.created_at DESC`,
      params
    );
    data = rows.map(({ _p_id, _p_name, _p_slug, _p_image_url, ...rest }) => ({
      ...rest,
      product: _p_id ? { id: _p_id, name: _p_name, slug: _p_slug, image_url: _p_image_url } : null,
    }));
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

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

  try {
    const { rows } = await query(
      `INSERT INTO product_reviews (
         product_id, author_name, rating, title, body, is_published,
         moderation_status, rejection_reason, fit_feedback, moderated_by, moderated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        product_id,
        author_name.trim(),
        numRating,
        title ? String(title).trim() : null,
        body ? String(body).trim() : null,
        modStatus === 'approved',
        modStatus,
        rejection_reason ? String(rejection_reason).trim() : null,
        fit_feedback || null,
        req.user.email,
        new Date().toISOString(),
      ]
    );
    res.status(201).json({ review: rows[0] });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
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

  let data;
  try {
    const entries = Object.entries(patch);
    const setClauses = entries.map(([col], idx) => `"${col}" = $${idx + 1}`).join(', ');
    const values = [...entries.map(([, val]) => val), req.params.id];
    const { rows } = await query(
      `UPDATE product_reviews SET ${setClauses} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (!rows[0]) return res.status(404).json({ error: 'Review not found' });
    data = rows[0];
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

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

  try {
    await query(
      `UPDATE product_reviews
       SET moderation_status = $1, is_published = $2, moderated_by = $3, moderated_at = $4
       WHERE id = ANY($5::uuid[])`,
      [moderation_status, moderation_status === 'approved', req.user.email, new Date().toISOString(), ids]
    );
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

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
  try {
    await query('DELETE FROM product_reviews WHERE id = $1', [req.params.id]);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'product_review',
    entityId: req.params.id,
  });

  res.status(204).send();
});

export default router;
