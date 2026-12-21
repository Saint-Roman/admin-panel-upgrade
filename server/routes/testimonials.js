import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('cms.manage'));

const testimonialSchema = z.object({
  quote: z.string().trim().min(1, 'Testimonial quote is required').max(2000),
  author_name: z.string().trim().min(1, 'Author name is required').max(140),
  author_role: z.string().trim().max(140).nullable().optional(),
  author_image_url: z.string().max(2048).nullable().optional(),
  rating: z.coerce.number().min(0).max(5).default(5),
  sort_order: z.coerce.number().int().min(0).max(9999).default(0),
  is_active: z.boolean().optional().default(true),
  approval_status: z.enum(['pending', 'approved', 'rejected']).optional().default('approved'),
});

const TESTIMONIAL_COLUMNS = [
  'quote',
  'author_name',
  'author_role',
  'author_image_url',
  'rating',
  'sort_order',
  'is_active',
  'approval_status',
];

router.get('/', async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM testimonials ORDER BY sort_order ASC');
    res.json({ testimonials: rows ?? [], total: (rows ?? []).length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', validateBody(testimonialSchema), async (req, res) => {
  try {
    const cols = [];
    const vals = [];
    for (const col of TESTIMONIAL_COLUMNS) {
      if (req.body[col] !== undefined) {
        cols.push(col);
        vals.push(req.body[col]);
      }
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO testimonials (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    res.status(201).json({ testimonial: rows[0] });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', validateBody(testimonialSchema.partial()), async (req, res) => {
  try {
    const { rows: beforeRows } = await query(
      'SELECT approval_status, is_active FROM testimonials WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const before = beforeRows[0] ?? null;

    const setClauses = [];
    const vals = [];
    for (const col of TESTIMONIAL_COLUMNS) {
      if (req.body[col] !== undefined) {
        vals.push(req.body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE testimonials SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Testimonial not found' });

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action:
        req.body.approval_status === 'approved'
          ? 'testimonial_approved'
          : req.body.approval_status === 'rejected'
          ? 'testimonial_rejected'
          : 'testimonial_updated',
      entityType: 'testimonial',
      entityId: data.id,
      before,
      after: { approval_status: data.approval_status, is_active: data.is_active },
      ip: req.ip,
    });

    res.json({ testimonial: data });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await query('DELETE FROM testimonials WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
