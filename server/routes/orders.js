import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { safeReleaseStock, optionalPermission } from '../lib/razorpay.js';

const router = Router();

const STATUSES = [
  'pending', 'confirmed', 'processing', 'packed', 'ready_to_ship', 'shipped',
  'delivered', 'cancelled', 'returned', 'refund_initiated', 'refund_completed',
];

const PAYMENT_STATUSES = ['unpaid', 'pending', 'paid', 'failed', 'partially_refunded', 'refunded'];

// Valid next-states per current status — mirrored in admin/src/pages/OrdersPage.tsx
const NEXT_STATUSES = {
  pending: ['confirmed', 'processing', 'packed', 'cancelled'],
  confirmed: ['processing', 'packed', 'ready_to_ship', 'cancelled'],
  processing: ['packed', 'ready_to_ship', 'cancelled'],
  packed: ['ready_to_ship', 'shipped', 'cancelled'],
  ready_to_ship: ['shipped', 'cancelled'],
  shipped: ['delivered', 'returned'],
  delivered: ['returned'],
  cancelled: [],
  returned: ['refund_initiated'],
  refund_initiated: ['refund_completed'],
  refund_completed: [],
};

const HIGH_VALUE_THRESHOLD = 3000;

const ORDER_SELECT = `
  id, order_number, status, customer_id, customer_name, customer_email, customer_phone, shipping_address,
  subtotal, shipping_fee, tax_amount, discount_amount, coupon_code, total, payment_method, payment_status,
  razorpay_order_id, razorpay_payment_id,
  tracking_number, courier, shipped_at, delivered_at, notes, created_at, updated_at,
  order_items(id, variant_id, sku, hsn_code, gst_percent, gst_amount, product_name, variant_label, quantity, unit_price, line_total,
    product_variants(product_id, sku, products(image_url, hsn_code, gst_percent)))
`;

function generateOrderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
  return `SR-${stamp}-${rand}`;
}

function decorateOrder(row) {
  const now = Date.now();
  const hoursSinceCreated = (now - new Date(row.created_at).getTime()) / 3_600_000;
  const hoursSinceUpdated = (now - new Date(row.updated_at).getTime()) / 3_600_000;

  const sla_breached =
    ((row.status === 'pending' || row.status === 'confirmed') && hoursSinceCreated > 24) ||
    ((row.status === 'packed' || row.status === 'ready_to_ship') && !row.shipped_at && hoursSinceUpdated > 24);

  const order_items = (row.order_items || []).map((item) => {
    const gstPercent = Number(item.gst_percent ?? item.product_variants?.products?.gst_percent ?? 0);
    const lineTotal = Number(item.line_total || 0);
    const computedGst = item.gst_amount != null && Number(item.gst_amount) > 0
      ? Number(item.gst_amount)
      : (gstPercent > 0 ? Math.round((lineTotal * gstPercent / (100 + gstPercent)) * 100) / 100 : 0);
    return {
      id: item.id,
      product_id: item.product_variants?.product_id ?? item.variant_id ?? item.id,
      variant_id: item.variant_id ?? null,
      sku: item.sku ?? item.product_variants?.sku ?? null,
      hsn_code: item.hsn_code ?? item.product_variants?.products?.hsn_code ?? null,
      gst_percent: gstPercent,
      gst_amount: computedGst,
      product_name: item.product_name,
      variant_label: item.variant_label,
      quantity: item.quantity,
      unit_price: Number(item.unit_price || 0),
      line_total: lineTotal,
      image_url: item.product_variants?.products?.image_url ?? null,
    };
  });

  return {
    ...row,
    tax_amount: Number(row.tax_amount ?? order_items.reduce((s, i) => s + i.gst_amount, 0)),
    order_items,
    sla_breached,
    high_value: Number(row.total) >= HIGH_VALUE_THRESHOLD,
  };
}

function applyFilters(query, params) {
  const { date_from, date_to, payment_status, payment_method, min_total, max_total, city, pincode, courier, search } = params;

  if (date_from) query = query.gte('created_at', date_from);
  if (date_to) query = query.lte('created_at', date_to);
  if (payment_status) query = query.eq('payment_status', payment_status);
  if (payment_method) query = query.eq('payment_method', payment_method);
  if (min_total) query = query.gte('total', Number(min_total));
  if (max_total) query = query.lte('total', Number(max_total));
  if (city) query = query.eq('shipping_address->>city', city);
  if (pincode) query = query.eq('shipping_address->>pincode', pincode);
  if (courier) query = query.eq('courier', courier);
  if (search) {
    const clean = String(search).replace(/[%_,()]/g, '').slice(0, 80);
    if (clean) {
      const term = `%${clean}%`;
      query = query.or(
        `order_number.ilike.${term},customer_name.ilike.${term},customer_phone.ilike.${term},tracking_number.ilike.${term}`
      );
    }
  }
  return query;
}

// 8 Overview Summary Cards calculated from real orders
router.get('/overview', requireAuth, requirePermission('orders.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin.from('orders').select('status, payment_status');
  if (error) return res.status(500).json({ error: error.message });

  const rows = data ?? [];
  res.json({
    total_orders: rows.length,
    new_orders: rows.filter((r) => r.status === 'pending').length,
    processing_orders: rows.filter((r) => ['processing', 'packed', 'ready_to_ship'].includes(r.status)).length,
    shipped_orders: rows.filter((r) => r.status === 'shipped').length,
    delivered_orders: rows.filter((r) => r.status === 'delivered').length,
    cancelled_orders: rows.filter((r) => r.status === 'cancelled').length,
    pending_payments: rows.filter((r) => ['unpaid', 'pending', 'failed'].includes(r.payment_status) && r.status !== 'cancelled').length,
    refunded_orders: rows.filter((r) => ['refund_initiated', 'refund_completed'].includes(r.status) || r.payment_status === 'refunded').length,
  });
});

// Declared before /:id so literal sub-paths (couriers, export, bulk) don't get swallowed by :id
router.get('/couriers', requireAuth, requirePermission('orders.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin.from('orders').select('courier').not('courier', 'is', null);
  if (error) return res.status(500).json({ error: error.message });

  const couriers = Array.from(new Set(data.map((r) => r.courier).filter(Boolean))).sort();
  res.json({ couriers });
});

// Dedicated export endpoint without the 200-row cap — fetches in 1,000-row PostgREST pages up to 10,000 rows.
router.get('/export', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const {
    status, date_from, date_to, payment_status, min_total, max_total,
    city, pincode, courier, search,
  } = req.query;

  const filterParams = { date_from, date_to, payment_status, min_total, max_total, city, pincode, courier, search };
  const MAX_EXPORT = 10000;
  const CHUNK_SIZE = 1000;
  const allRows = [];

  for (let offset = 0; offset < MAX_EXPORT; offset += CHUNK_SIZE) {
    let query = applyFilters(
      supabaseAdmin.from('orders').select(ORDER_SELECT),
      filterParams
    );
    if (status) query = query.eq('status', status);
    query = query.order('created_at', { ascending: false }).range(offset, offset + CHUNK_SIZE - 1);

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    if (!data || data.length === 0) break;
    allRows.push(...data);
    if (data.length < CHUNK_SIZE) break;
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'orders_export',
    entityType: 'order',
    entityId: null,
    details: { count: allRows.length, filters: { status, date_from, date_to, payment_status, courier } },
  });

  res.json({
    orders: allRows.map(decorateOrder),
    total: allRows.length,
  });
});

// Bulk status update — restores stock once per cancelled order
router.patch('/bulk', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { ids, status } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}` });
  }

  const { data: currentRows, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_number, status, order_items(variant_id, quantity)')
    .in('id', ids);
  if (fetchError) return res.status(500).json({ error: fetchError.message });

  const timestampPatch = {};
  if (status === 'shipped') timestampPatch.shipped_at = new Date().toISOString();
  if (status === 'delivered') timestampPatch.delivered_at = new Date().toISOString();

  const updated = [];
  const failed = [];

  for (const row of currentRows) {
    const allowed = NEXT_STATUSES[row.status] || [];
    if (!allowed.includes(status)) {
      failed.push({ id: row.id, order_number: row.order_number, reason: `Cannot move from "${row.status}" to "${status}"` });
      continue;
    }

    const { error: updateError } = await supabaseAdmin
      .from('orders')
      .update({ status, updated_at: new Date().toISOString(), ...timestampPatch })
      .eq('id', row.id);

    if (updateError) {
      failed.push({ id: row.id, order_number: row.order_number, reason: updateError.message });
      continue;
    }

    if (status === 'cancelled' && row.status !== 'cancelled') {
      await safeReleaseStock(row.order_items || [], row.id, 'bulk_order_cancelled');
    }

    updated.push(row.id);
    logAudit({
      actorEmail: req.user.email,
      action: 'status_change',
      entityType: 'order',
      entityId: row.id,
      details: {
        order_number: row.order_number,
        old_status: row.status,
        new_status: status,
        bulk: true,
        source: 'manual',
      },
    });
  }

  const notFound = ids.filter((id) => !currentRows.some((r) => r.id === id));
  for (const id of notFound) failed.push({ id, order_number: null, reason: 'Order not found' });

  res.json({ updated, failed });
});

router.get('/', requireAuth, requirePermission('orders.view'), async (req, res) => {
  const {
    status, date_from, date_to, payment_status, payment_method, min_total, max_total,
    city, pincode, courier, search, sort = 'newest', limit, offset,
  } = req.query;

  const filterParams = { date_from, date_to, payment_status, payment_method, min_total, max_total, city, pincode, courier, search };
  const pageLimit = Math.min(Number(limit) || 25, 200);
  const pageOffset = Math.max(Number(offset) || 0, 0);

  const countsQuery = applyFilters(supabaseAdmin.from('orders').select('status'), filterParams);
  const { data: countsRows, error: countsError } = await countsQuery;
  if (countsError) return res.status(500).json({ error: countsError.message });

  const counts = { all: countsRows.length };
  for (const s of STATUSES) counts[s] = 0;
  for (const row of countsRows) counts[row.status] = (counts[row.status] || 0) + 1;

  let query = applyFilters(
    supabaseAdmin.from('orders').select(ORDER_SELECT, { count: 'exact' }),
    filterParams
  );
  if (status) query = query.eq('status', status);

  if (sort === 'oldest') query = query.order('created_at', { ascending: true });
  else if (sort === 'highest_total') query = query.order('total', { ascending: false });
  else if (sort === 'lowest_total') query = query.order('total', { ascending: true });
  else query = query.order('created_at', { ascending: false });

  query = query.range(pageOffset, pageOffset + pageLimit - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  res.json({
    orders: data.map(decorateOrder),
    total: count ?? data.length,
    limit: pageLimit,
    offset: pageOffset,
    counts,
  });
});

router.get('/:id', requireAuth, requirePermission('orders.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(ORDER_SELECT)
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(404).json({ error: error.message });

  const safeTableQuery = async (table, filterCol) => {
    try {
      const r = await supabaseAdmin.from(table).select('*').eq(filterCol, req.params.id).order('created_at', { ascending: true });
      return r.error ? [] : r.data ?? [];
    } catch {
      return [];
    }
  };

  const [timelineRes, returns, paymentAttempts, refunds, shipments] = await Promise.all([
    supabaseAdmin
      .from('audit_logs')
      .select('id, actor_email, action, details, created_at')
      .eq('entity_type', 'order')
      .eq('entity_id', req.params.id)
      .in('action', ['status_change', 'payment_status_change', 'status_override'])
      .order('created_at', { ascending: true }),
    safeTableQuery('returns', 'order_id'),
    safeTableQuery('payment_attempts', 'order_id'),
    safeTableQuery('refunds', 'order_id'),
    safeTableQuery('shipments', 'order_id'),
  ]);

  let trackingEvents = [];
  if (shipments.length > 0) {
    try {
      const { data: te } = await supabaseAdmin
        .from('tracking_events')
        .select('*')
        .in('shipment_id', shipments.map((s) => s.id))
        .order('event_time', { ascending: true });
      trackingEvents = te ?? [];
    } catch {
      trackingEvents = [];
    }
  }

  const refundedTotal =
    returns.filter((r) => r.status === 'refunded').reduce((sum, r) => sum + Number(r.refund_amount || 0), 0) +
    refunds.filter((r) => r.status === 'processed' || r.status === 'completed').reduce((sum, r) => sum + Number(r.amount || 0), 0);

  res.json({
    order: decorateOrder(data),
    timeline: timelineRes.data || [],
    returns,
    payment_attempts: paymentAttempts,
    refunds,
    refunded_total: refundedTotal,
    shipments,
    tracking_events: trackingEvents,
  });
});

router.post('/', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { customer_id, customer_name, customer_email, customer_phone, shipping_address, shipping_fee, notes, items } = req.body;

  if (!customer_name || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'customer_name and at least one item are required' });
  }

  const subtotal = items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0);
  const total = subtotal + Number(shipping_fee || 0);

  const { data: order, error: orderError } = await supabaseAdmin
    .from('orders')
    .insert({
      order_number: generateOrderNumber(),
      customer_id: customer_id || null,
      customer_name,
      customer_email: customer_email || null,
      customer_phone: customer_phone || null,
      shipping_address: shipping_address || null,
      subtotal,
      shipping_fee: shipping_fee || 0,
      total,
      notes: notes || null,
    })
    .select()
    .single();

  if (orderError) return res.status(400).json({ error: orderError.message });

  const rows = items.map((item) => ({
    order_id: order.id,
    variant_id: item.variant_id || null,
    product_name: item.product_name,
    variant_label: item.variant_label || null,
    quantity: item.quantity,
    unit_price: item.unit_price,
    line_total: item.unit_price * item.quantity,
  }));

  const { error: itemsError } = await supabaseAdmin.from('order_items').insert(rows);
  if (itemsError) return res.status(400).json({ error: itemsError.message });

  for (const item of items) {
    if (!item.variant_id) continue;
    const { data: variant } = await supabaseAdmin
      .from('product_variants')
      .select('stock_quantity')
      .eq('id', item.variant_id)
      .single();
    if (!variant) continue;
    await supabaseAdmin
      .from('product_variants')
      .update({ stock_quantity: Math.max(0, variant.stock_quantity - item.quantity) })
      .eq('id', item.variant_id);
  }

  res.status(201).json({ order });
});

router.put('/:id', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { status, tracking_number, courier, notes, payment_status, override, override_reason } = req.body;

  if (status && !STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}` });
  }
  if (payment_status && !PAYMENT_STATUSES.includes(payment_status)) {
    return res.status(400).json({ error: `payment_status must be one of: ${PAYMENT_STATUSES.join(', ')}` });
  }

  const { data: before, error: beforeErr } = await supabaseAdmin
    .from('orders')
    .select('id, status, payment_status, order_number, order_items(variant_id, quantity)')
    .eq('id', req.params.id)
    .single();

  if (beforeErr || !before) return res.status(404).json({ error: 'Order not found' });

  const isStatusChanging = status !== undefined && status !== before.status;
  if (isStatusChanging) {
    const allowed = NEXT_STATUSES[before.status] || [];
    if (!allowed.includes(status)) {
      if (!override) {
        return res.status(400).json({ error: `Cannot move from "${before.status}" to "${status}". Use Manual Override with a reason if authorized.` });
      }
      if (!override_reason || !String(override_reason).trim()) {
        return res.status(400).json({ error: 'A mandatory reason is required for manual status overrides' });
      }
    }
  }

  const patch = { updated_at: new Date().toISOString() };
  if (status !== undefined) patch.status = status;
  if (tracking_number !== undefined) patch.tracking_number = tracking_number;
  if (courier !== undefined) patch.courier = courier;
  if (notes !== undefined) patch.notes = notes;
  if (payment_status !== undefined) patch.payment_status = payment_status;
  if (status === 'shipped') patch.shipped_at = new Date().toISOString();
  if (status === 'delivered') patch.delivered_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from('orders')
    .update(patch)
    .eq('id', req.params.id)
    .select(ORDER_SELECT)
    .single();

  if (error) return res.status(400).json({ error: error.message });

  // Restore reserved/on-hand stock once when cancelling an order
  if (isStatusChanging && status === 'cancelled' && before.status !== 'cancelled') {
    await safeReleaseStock(before.order_items || [], before.id, override_reason || 'order_cancelled');
  }

  if (isStatusChanging) {
    logAudit({
      actorEmail: req.user.email,
      action: override ? 'status_override' : 'status_change',
      entityType: 'order',
      entityId: req.params.id,
      details: {
        order_number: before.order_number,
        old_status: before.status,
        new_status: status,
        override: Boolean(override),
        reason: override_reason ? String(override_reason).trim() : null,
        source: 'manual',
      },
    });
  }

  if (payment_status !== undefined && payment_status !== before.payment_status) {
    logAudit({
      actorEmail: req.user.email,
      action: 'payment_status_change',
      entityType: 'order',
      entityId: req.params.id,
      details: {
        order_number: before.order_number,
        old_payment_status: before.payment_status,
        new_payment_status: payment_status,
        source: 'manual',
      },
    });
  }

  res.json({ order: decorateOrder(data) });
});

export default router;
