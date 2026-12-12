import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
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

router.get('/', async (req, res) => {
  const { data, error } = await supabaseAdmin.from('testimonials').select('*').order('sort_order', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ testimonials: data ?? [], total: (data ?? []).length });
});

router.post('/', validateBody(testimonialSchema), async (req, res) => {
  const { data, error } = await supabaseAdmin.from('testimonials').insert(req.body).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ testimonial: data });
});

router.put('/:id', validateBody(testimonialSchema.partial()), async (req, res) => {
  const { data: before } = await supabaseAdmin.from('testimonials').select('approval_status, is_active').eq('id', req.params.id).maybeSingle();
  const { data, error } = await supabaseAdmin
    .from('testimonials')
    .update({ ...req.body, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });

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
});

router.delete('/:id', async (req, res) => {
  const { error } = await supabaseAdmin.from('testimonials').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

export default router;
