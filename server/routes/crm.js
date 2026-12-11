import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { hasPermission, requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { loadCustomersWithStats } from '../lib/customerStats.js';

const router = Router();

const segmentSchema = z.object({
  name: z.string().trim().min(1, 'Segment name is required').max(120),
  description: z.string().max(400).nullable().optional(),
  min_orders: z.coerce.number().int().min(0).default(0),
  min_spend: z.coerce.number().min(0).default(0),
});

function matches(customer, segment) {
  return (
    customer.order_count >= segment.min_orders &&
    customer.lifetime_value >= Number(segment.min_spend)
  );
}

router.get('/segments', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const maskPii = !hasPermission(req.user, 'customers.view_pii');
    const [{ data: segments, error }, customers] = await Promise.all([
      supabaseAdmin.from('customer_segments').select('*').order('created_at', { ascending: false }),
      loadCustomersWithStats({ maskPii }),
    ]);
    if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });

    const rows = (segments ?? []).map((seg) => {
      const members = customers.filter((c) => matches(c, seg));
      return {
        ...seg,
        member_count: members.length,
        members,
      };
    });

    res.json({ segments: rows, total_customers: customers.length });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

router.post('/segments', requireAuth, requirePermission('customers.edit', 'marketing.manage'), validateBody(segmentSchema), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('customer_segments')
    .insert({
      name: req.body.name,
      description: req.body.description ?? null,
      min_orders: req.body.min_orders,
      min_spend: req.body.min_spend,
    })
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.status(201).json({ segment: data });
});

router.put('/segments/:id', requireAuth, requirePermission('customers.edit', 'marketing.manage'), validateBody(segmentSchema), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('customer_segments')
    .update({
      name: req.body.name,
      description: req.body.description ?? null,
      min_orders: req.body.min_orders,
      min_spend: req.body.min_spend,
    })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ segment: data });
});

router.delete('/segments/:id', requireAuth, requirePermission('customers.edit', 'marketing.manage'), async (req, res) => {
  const { error } = await supabaseAdmin.from('customer_segments').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.status(204).send();
});

export default router;
