import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('marketing.manage'));

router.get('/', requireAuth, async (req, res) => {
  const { data: influencers, error } = await supabaseAdmin.from('influencers').select('*');
  if (error) return res.status(500).json({ error: error.message });

  const { data: orders, error: ordersError } = await supabaseAdmin
    .from('orders')
    .select('coupon_code, total, status')
    .not('coupon_code', 'is', null)
    .not('status', 'in', '(cancelled,refund_completed)');
  if (ordersError) return res.status(500).json({ error: ordersError.message });

  const salesByCoupon = new Map();
  for (const order of orders) {
    salesByCoupon.set(order.coupon_code, (salesByCoupon.get(order.coupon_code) || 0) + Number(order.total));
  }

  const rows = influencers.map((inf) => {
    const sales = inf.coupon_code ? salesByCoupon.get(inf.coupon_code) || 0 : 0;
    return {
      ...inf,
      sales,
      commission_earned: (sales * inf.commission_percent) / 100,
    };
  });

  res.json({ influencers: rows });
});

router.post('/', async (req, res) => {
  const { data, error } = await supabaseAdmin.from('influencers').insert(req.body).select().single();
  if (error) return res.status(400).json({ error: error.message });
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'influencer_created',
    entityType: 'influencer',
    entityId: data.id,
    after: { name: data.name, coupon_code: data.coupon_code },
    ip: req.ip,
  });
  res.status(201).json({ influencer: data });
});

router.put('/:id', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('influencers')
    .update({ ...req.body, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'influencer_updated',
    entityType: 'influencer',
    entityId: data.id,
    after: { name: data.name, coupon_code: data.coupon_code, commission_percent: data.commission_percent },
    ip: req.ip,
  });
  res.json({ influencer: data });
});

router.delete('/:id', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin.from('influencers').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

export default router;
