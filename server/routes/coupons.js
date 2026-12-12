import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('marketing.manage'));

const couponSchema = z.object({
  code: z.string().trim().min(2, 'Coupon code is required').max(40),
  description: z.string().trim().max(300).nullable().optional(),
  type: z.enum(['percentage', 'flat', 'free_shipping']),
  value: z.coerce.number().min(0).default(0),
  min_order_value: z.coerce.number().min(0).default(0),
  max_discount: z.coerce.number().min(0).nullable().optional(),
  usage_limit: z.coerce.number().int().min(1).nullable().optional(),
  per_customer_limit: z.coerce.number().int().min(1).nullable().optional(),
  starts_at: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  is_active: z.boolean().optional(),
});

router.get('/', async (req, res) => {
  const { data, error } = await supabaseAdmin.from('coupons').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ coupons: data ?? [] });
});

router.post('/', validateBody(couponSchema), async (req, res) => {
  const code = req.body.code.toUpperCase().trim();
  const { data: existing } = await supabaseAdmin.from('coupons').select('id').ilike('code', code).maybeSingle();
  if (existing) {
    return res.status(409).json({ error: `Coupon code "${code}" already exists`, code: 'DUPLICATE_COUPON' });
  }

  const { data, error } = await supabaseAdmin.from('coupons').insert({ ...req.body, code }).select().single();
  if (error) return res.status(400).json({ error: error.message });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'coupon_created',
    entityType: 'coupon',
    entityId: data.id,
    after: { code: data.code, type: data.type, value: data.value, expires_at: data.expires_at },
    ip: req.ip,
  });

  res.status(201).json({ coupon: data });
});

router.put('/:id', validateBody(couponSchema.partial()), async (req, res) => {
  const { data: before } = await supabaseAdmin.from('coupons').select('*').eq('id', req.params.id).maybeSingle();
  const body = { ...req.body, updated_at: new Date().toISOString() };
  if (body.code) body.code = body.code.toUpperCase().trim();

  const { data, error } = await supabaseAdmin.from('coupons').update(body).eq('id', req.params.id).select().single();
  if (error) return res.status(400).json({ error: error.message });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'coupon_updated',
    entityType: 'coupon',
    entityId: data.id,
    before: before ? { code: before.code, value: before.value, is_active: before.is_active } : undefined,
    after: { code: data.code, value: data.value, is_active: data.is_active },
    ip: req.ip,
  });

  res.json({ coupon: data });
});

router.delete('/:id', async (req, res) => {
  const { data: before } = await supabaseAdmin.from('coupons').select('id, code').eq('id', req.params.id).maybeSingle();
  const { error } = await supabaseAdmin.from('coupons').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'coupon_deleted',
    entityType: 'coupon',
    entityId: req.params.id,
    before,
    ip: req.ip,
  });

  res.status(204).send();
});

export default router;
