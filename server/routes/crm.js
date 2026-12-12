import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { hasPermission, requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import {
  computeCustomerMetrics,
  EXCLUDED_ORDER_STATUSES,
  loadCustomersWithStats,
  maskEmail,
  maskPhone,
} from '../lib/customerStats.js';

const router = Router();

const segmentSchema = z.object({
  name: z.string().trim().min(1, 'Segment name is required').max(120),
  description: z.string().max(400).nullable().optional(),
  min_orders: z.coerce.number().int().min(0).default(0),
  min_spend: z.coerce.number().min(0).default(0),
});

const AUTO_SEGMENT_META = [
  { id: 'new', name: 'New Customers', rule: 'Registered within last 30 days' },
  { id: 'first_time', name: 'First-Time Buyers', rule: 'Exactly 1 eligible order' },
  { id: 'returning', name: 'Returning Customers', rule: '2 or more eligible orders' },
  { id: 'frequent', name: 'Frequent Buyers', rule: '4 or more eligible orders' },
  { id: 'high_value', name: 'High-Value Customers', rule: 'Net spending ≥ ₹5,000' },
  { id: 'at_risk', name: 'At-Risk Customers', rule: 'Previous buyers with no order in 60+ days' },
  { id: 'inactive', name: 'Inactive Customers', rule: 'No order in 90+ days and no recent activity' },
];

function matchesCustomSegment(customer, segment) {
  return (
    customer.order_count >= Number(segment.min_orders || 0) &&
    customer.net_spend >= Number(segment.min_spend || 0)
  );
}

// ─── 1. CRM Overview Summary Cards ──────────────────────────────────────
router.get('/overview', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const customers = await loadCustomersWithStats();
    res.json({
      total_customers: customers.length,
      new_customers: customers.filter((c) => c.auto_segments.includes('new')).length,
      returning_customers: customers.filter((c) => c.auto_segments.includes('returning')).length,
      active_customers: customers.filter((c) => c.status === 'active').length,
      inactive_customers: customers.filter((c) => c.status === 'inactive').length,
      high_value_customers: customers.filter((c) => c.auto_segments.includes('high_value')).length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'CRM_OVERVIEW_FAILED' });
  }
});

// ─── 2. CRM Customer Directory (Search, Filter, Sort, Pagination) ───────
router.get('/directory', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const maskPii = !hasPermission(req.user, 'customers.view_pii');
    const [customers, { data: customSegments }] = await Promise.all([
      loadCustomersWithStats({ maskPii }),
      supabaseAdmin.from('customer_segments').select('*'),
    ]);

    const {
      search,
      segment,
      reg_from,
      reg_to,
      active_from,
      active_to,
      min_spend,
      max_spend,
      min_orders,
      max_orders,
      sort = 'newest',
      page = '1',
      limit = '20',
    } = req.query;

    let rows = customers;

    if (search) {
      const q = String(search).trim().toLowerCase();
      rows = rows.filter(
        (c) =>
          c.id.toLowerCase().includes(q) ||
          (c.name || '').toLowerCase().includes(q) ||
          (c.email || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q)
      );
    }

    if (segment && segment !== 'all') {
      const customSeg = (customSegments ?? []).find((s) => s.id === segment);
      if (customSeg) {
        rows = rows.filter((c) => matchesCustomSegment(c, customSeg));
      } else {
        rows = rows.filter((c) => c.auto_segments.includes(String(segment)));
      }
    }

    if (reg_from) {
      const fromMs = new Date(String(reg_from)).getTime();
      rows = rows.filter((c) => c.created_at && new Date(c.created_at).getTime() >= fromMs);
    }
    if (reg_to) {
      const toDate = new Date(String(reg_to));
      toDate.setHours(23, 59, 59, 999);
      rows = rows.filter((c) => c.created_at && new Date(c.created_at).getTime() <= toDate.getTime());
    }
    if (active_from) {
      const fromMs = new Date(String(active_from)).getTime();
      rows = rows.filter((c) => c.last_active_date && new Date(c.last_active_date).getTime() >= fromMs);
    }
    if (active_to) {
      const toDate = new Date(String(active_to));
      toDate.setHours(23, 59, 59, 999);
      rows = rows.filter((c) => c.last_active_date && new Date(c.last_active_date).getTime() <= toDate.getTime());
    }
    if (min_spend !== undefined && min_spend !== '') {
      rows = rows.filter((c) => c.net_spend >= Number(min_spend));
    }
    if (max_spend !== undefined && max_spend !== '') {
      rows = rows.filter((c) => c.net_spend <= Number(max_spend));
    }
    if (min_orders !== undefined && min_orders !== '') {
      rows = rows.filter((c) => c.order_count >= Number(min_orders));
    }
    if (max_orders !== undefined && max_orders !== '') {
      rows = rows.filter((c) => c.order_count <= Number(max_orders));
    }

    if (sort === 'highest_spend') {
      rows = rows.slice().sort((a, b) => b.net_spend - a.net_spend);
    } else if (sort === 'recent_activity') {
      rows = rows.slice().sort((a, b) => {
        const ta = a.last_active_date ? new Date(a.last_active_date).getTime() : 0;
        const tb = b.last_active_date ? new Date(b.last_active_date).getTime() : 0;
        return tb - ta;
      });
    } else {
      rows = rows.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const pageLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const total = rows.length;
    const paged = rows.slice((pageNum - 1) * pageLimit, pageNum * pageLimit);

    res.json({
      customers: paged,
      total,
      page: pageNum,
      limit: pageLimit,
      total_pages: Math.max(1, Math.ceil(total / pageLimit)),
      pii_masked: maskPii,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'CRM_DIRECTORY_FAILED' });
  }
});

// ─── 3. Detailed Customer CRM Profile ───────────────────────────────────
router.get('/customers/:id', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const maskPii = !hasPermission(req.user, 'customers.view_pii');
    const id = req.params.id;

    const [custRes, ordersRes, ticketsRes, cartsRes, segmentsRes] = await Promise.all([
      supabaseAdmin.from('customers').select('*').eq('id', id).maybeSingle(),
      supabaseAdmin
        .from('orders')
        .select(`
          id, order_number, status, payment_status, payment_method, subtotal, discount_amount,
          shipping_fee, total, shipping_address, created_at,
          order_items(id, variant_id, product_name, variant_label, quantity, unit_price, line_total,
            product_variants(product_id))
        `)
        .eq('customer_id', id)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('support_tickets')
        .select('id, ticket_number, subject, status, priority, created_at')
        .eq('customer_id', id)
        .order('created_at', { ascending: false }),
      supabaseAdmin.from('carts').select('updated_at').eq('customer_id', id).maybeSingle(),
      supabaseAdmin.from('customer_segments').select('*'),
    ]);

    if (custRes.error) return res.status(500).json({ error: custRes.error.message });
    if (!custRes.data) return res.status(404).json({ error: 'Customer not found', code: 'NOT_FOUND' });

    const orders = ordersRes.data ?? [];
    const orderIds = orders.map((o) => o.id);
    const { data: returns } =
      orderIds.length > 0
        ? await supabaseAdmin.from('returns').select('*').in('order_id', orderIds).order('created_at', { ascending: false })
        : { data: [] };

    const ticketLatest = (ticketsRes.data ?? [])[0]?.created_at ?? null;
    const cartLatest = cartsRes.data?.updated_at ?? null;
    const candidates = [custRes.data.last_active_at, cartLatest, ticketLatest].filter(Boolean);
    const lastActiveDate =
      candidates.length > 0
        ? candidates.sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0]
        : null;

    const metrics = computeCustomerMetrics({
      customer: custRes.data,
      orders,
      returns: returns ?? [],
      lastActiveDate,
    });

    // Aggregate most purchased products from eligible orders
    const productMap = new Map();
    for (const o of orders) {
      if (EXCLUDED_ORDER_STATUSES.has(o.status)) continue;
      for (const item of o.order_items ?? []) {
        const key = item.product_variants?.product_id || item.product_name;
        const curr = productMap.get(key) || {
          product_id: item.product_variants?.product_id || null,
          product_name: item.product_name,
          units: 0,
          total_spent: 0,
        };
        curr.units += Number(item.quantity || 0);
        curr.total_spent += Number(item.line_total || 0);
        productMap.set(key, curr);
      }
    }
    const mostPurchasedProducts = Array.from(productMap.values())
      .sort((a, b) => b.units - a.units)
      .slice(0, 5);

    const matchedCustomSegments = (segmentsRes.data ?? [])
      .filter((s) => matchesCustomSegment(metrics, s))
      .map((s) => ({ id: s.id, name: s.name }));

    const safeCustomer = maskPii
      ? { ...custRes.data, email: maskEmail(custRes.data.email), phone: maskPhone(custRes.data.phone) }
      : custRes.data;

    res.json({
      customer: safeCustomer,
      metrics,
      most_purchased_products: mostPurchasedProducts,
      orders,
      returns: returns ?? [],
      tickets: ticketsRes.data ?? [],
      custom_segments: matchedCustomSegments,
      consent: {
        email_marketing_consent: Boolean(custRes.data.email_marketing_consent),
        whatsapp_marketing_consent: Boolean(custRes.data.whatsapp_marketing_consent),
        sms_marketing_consent: Boolean(custRes.data.sms_marketing_consent),
        whatsapp_opted_out: Boolean(custRes.data.whatsapp_opted_out),
        transactional_enabled: true, // Always separate from promotional consent
        consent_updated_at: custRes.data.consent_updated_at || null,
      },
      pii_masked: maskPii,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'CRM_PROFILE_FAILED' });
  }
});

// ─── 4. Automatic & Custom Segments ─────────────────────────────────────
router.get('/segments', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const maskPii = !hasPermission(req.user, 'customers.view_pii');
    const [{ data: segments, error }, customers] = await Promise.all([
      supabaseAdmin.from('customer_segments').select('*').order('created_at', { ascending: false }),
      loadCustomersWithStats({ maskPii }),
    ]);
    if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });

    const autoSegments = AUTO_SEGMENT_META.map((meta) => {
      const members = customers.filter((c) => c.auto_segments.includes(meta.id));
      return { ...meta, member_count: members.length };
    });

    const rows = (segments ?? []).map((seg) => {
      const members = customers.filter((c) => matchesCustomSegment(c, seg));
      return {
        ...seg,
        member_count: members.length,
        members,
      };
    });

    res.json({ auto_segments: autoSegments, segments: rows, total_customers: customers.length });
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
