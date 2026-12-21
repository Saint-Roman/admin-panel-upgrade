import { Router } from 'express';
import { query, withTransaction } from '../config/db.js';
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

const ORDER_COLUMNS = `
  id, order_number, status, customer_id, customer_name, customer_email, customer_phone, shipping_address,
  subtotal, shipping_fee, tax_amount, discount_amount, coupon_code, total, payment_method, payment_status,
  razorpay_order_id, razorpay_payment_id,
  tracking_number, courier, shipped_at, delivered_at, notes, created_at, updated_at
`;

const SORT_MAP = {
  oldest: 'created_at ASC',
  highest_total: 'total DESC',
  lowest_total: 'total ASC',
  newest: 'created_at DESC',
};

const SAFE_ORDER_CHILD_QUERIES = {
  returns: 'SELECT * FROM returns WHERE order_id = $1 ORDER BY created_at ASC',
  payment_attempts: 'SELECT * FROM payment_attempts WHERE order_id = $1 ORDER BY created_at ASC',
  refunds: 'SELECT * FROM refunds WHERE order_id = $1 ORDER BY created_at ASC',
  shipments: 'SELECT * FROM shipments WHERE order_id = $1 ORDER BY created_at ASC',
};

function generateOrderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
  return `SR-${stamp}-${rand}`;
}

async function attachOrderItems(orders) {
  if (!orders || orders.length === 0) return [];
  const orderIds = orders.map((o) => o.id);
  const { rows } = await query(
    `SELECT oi.id, oi.order_id, oi.variant_id, oi.sku, oi.hsn_code, oi.gst_percent, oi.gst_amount,
            oi.product_name, oi.variant_label, oi.quantity, oi.unit_price, oi.line_total,
            pv.id AS _pv_id, pv.product_id AS _pv_product_id, pv.sku AS _pv_sku,
            p.id AS _p_id, p.image_url AS _p_image_url, p.hsn_code AS _p_hsn_code, p.gst_percent AS _p_gst_percent
     FROM order_items oi
     LEFT JOIN product_variants pv ON pv.id = oi.variant_id
     LEFT JOIN products p ON p.id = pv.product_id
     WHERE oi.order_id = ANY($1::uuid[])`,
    [orderIds]
  );

  const byOrderId = new Map();
  for (const r of rows) {
    const list = byOrderId.get(r.order_id) || [];
    list.push({
      id: r.id,
      variant_id: r.variant_id,
      sku: r.sku,
      hsn_code: r.hsn_code,
      gst_percent: r.gst_percent,
      gst_amount: r.gst_amount,
      product_name: r.product_name,
      variant_label: r.variant_label,
      quantity: r.quantity,
      unit_price: r.unit_price,
      line_total: r.line_total,
      product_variants: r._pv_id
        ? {
            product_id: r._pv_product_id,
            sku: r._pv_sku,
            products: r._p_id
              ? {
                  image_url: r._p_image_url,
                  hsn_code: r._p_hsn_code,
                  gst_percent: r._p_gst_percent,
                }
              : null,
          }
        : null,
    });
    byOrderId.set(r.order_id, list);
  }

  return orders.map((o) => ({
    ...o,
    order_items: byOrderId.get(o.id) || [],
  }));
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

function buildFilterWhere(params, status = null) {
  const { date_from, date_to, payment_status, payment_method, min_total, max_total, city, pincode, courier, search } = params;
  const conditions = [];
  const values = [];

  if (date_from) {
    values.push(date_from);
    conditions.push(`created_at >= $${values.length}`);
  }
  if (date_to) {
    values.push(date_to);
    conditions.push(`created_at <= $${values.length}`);
  }
  if (payment_status) {
    values.push(payment_status);
    conditions.push(`payment_status = $${values.length}`);
  }
  if (payment_method) {
    values.push(payment_method);
    conditions.push(`payment_method = $${values.length}`);
  }
  if (min_total) {
    values.push(Number(min_total));
    conditions.push(`total >= $${values.length}`);
  }
  if (max_total) {
    values.push(Number(max_total));
    conditions.push(`total <= $${values.length}`);
  }
  if (city) {
    values.push(city);
    conditions.push(`shipping_address->>'city' = $${values.length}`);
  }
  if (pincode) {
    values.push(pincode);
    conditions.push(`shipping_address->>'pincode' = $${values.length}`);
  }
  if (courier) {
    values.push(courier);
    conditions.push(`courier = $${values.length}`);
  }
  if (search) {
    const clean = String(search).replace(/[%_,()]/g, '').slice(0, 80);
    if (clean) {
      values.push(`%${clean}%`);
      const idx = values.length;
      conditions.push(
        `(order_number ILIKE $${idx} OR customer_name ILIKE $${idx} OR customer_phone ILIKE $${idx} OR tracking_number ILIKE $${idx})`
      );
    }
  }
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }

  return {
    whereSql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    values,
  };
}

// 8 Overview Summary Cards calculated from real orders
router.get('/overview', requireAuth, requirePermission('orders.view'), async (req, res) => {
  try {
    const { rows } = await query('SELECT status, payment_status FROM orders');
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
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Declared before /:id so literal sub-paths (couriers, export, bulk) don't get swallowed by :id
router.get('/couriers', requireAuth, requirePermission('orders.view'), async (req, res) => {
  try {
    const { rows } = await query('SELECT DISTINCT courier FROM orders WHERE courier IS NOT NULL');
    const couriers = Array.from(new Set(rows.map((r) => r.courier).filter(Boolean))).sort();
    res.json({ couriers });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Dedicated export endpoint without the 200-row cap — fetches up to 10,000 rows.
router.get('/export', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const {
    status, date_from, date_to, payment_status, min_total, max_total,
    city, pincode, courier, search,
  } = req.query;

  const filterParams = { date_from, date_to, payment_status, min_total, max_total, city, pincode, courier, search };
  const MAX_EXPORT = 10000;

  try {
    const { whereSql, values } = buildFilterWhere(filterParams, status);
    values.push(MAX_EXPORT);
    const { rows } = await query(
      `SELECT ${ORDER_COLUMNS}
       FROM orders
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${values.length}`,
      values
    );

    const allRows = await attachOrderItems(rows);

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
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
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

  let currentRows;
  try {
    const { rows: orderRows } = await query(
      'SELECT id, order_number, status FROM orders WHERE id = ANY($1::uuid[])',
      [ids]
    );
    const orderIds = orderRows.map((r) => r.id);
    const itemsByOrder = new Map();
    if (orderIds.length > 0) {
      const { rows: itemRows } = await query(
        'SELECT order_id, variant_id, quantity FROM order_items WHERE order_id = ANY($1::uuid[])',
        [orderIds]
      );
      for (const item of itemRows) {
        const list = itemsByOrder.get(item.order_id) || [];
        list.push({ variant_id: item.variant_id, quantity: item.quantity });
        itemsByOrder.set(item.order_id, list);
      }
    }
    currentRows = orderRows.map((r) => ({ ...r, order_items: itemsByOrder.get(r.id) || [] }));
  } catch (fetchError) {
    return res.status(500).json({ error: fetchError.message });
  }

  const nowIso = new Date().toISOString();
  const updated = [];
  const failed = [];

  for (const row of currentRows) {
    const allowed = NEXT_STATUSES[row.status] || [];
    if (!allowed.includes(status)) {
      failed.push({ id: row.id, order_number: row.order_number, reason: `Cannot move from "${row.status}" to "${status}"` });
      continue;
    }

    try {
      const setClauses = ['status = $1', 'updated_at = $2'];
      const params = [status, nowIso];
      if (status === 'shipped') {
        params.push(nowIso);
        setClauses.push(`shipped_at = $${params.length}`);
      }
      if (status === 'delivered') {
        params.push(nowIso);
        setClauses.push(`delivered_at = $${params.length}`);
      }
      params.push(row.id);

      await query(
        `UPDATE orders SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
        params
      );
    } catch (updateError) {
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

  try {
    const baseFilter = buildFilterWhere(filterParams);
    const { rows: countsRows } = await query(
      `SELECT status FROM orders ${baseFilter.whereSql}`,
      baseFilter.values
    );

    const counts = { all: countsRows.length };
    for (const s of STATUSES) counts[s] = 0;
    for (const row of countsRows) counts[row.status] = (counts[row.status] || 0) + 1;

    const listFilter = buildFilterWhere(filterParams, status);
    const orderBy = SORT_MAP[sort] || SORT_MAP.newest;

    const listParams = [...listFilter.values, pageLimit, pageOffset];
    const limitIdx = listParams.length - 1;
    const offsetIdx = listParams.length;

    const [countRes, ordersRes] = await Promise.all([
      query(`SELECT COUNT(*)::int AS total FROM orders ${listFilter.whereSql}`, listFilter.values),
      query(
        `SELECT ${ORDER_COLUMNS}
         FROM orders
         ${listFilter.whereSql}
         ORDER BY ${orderBy}
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        listParams
      ),
    ]);

    const ordersWithItems = await attachOrderItems(ordersRes.rows);
    const total = countRes.rows[0]?.total ?? ordersWithItems.length;

    res.json({
      orders: ordersWithItems.map(decorateOrder),
      total,
      limit: pageLimit,
      offset: pageOffset,
      counts,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/:id', requireAuth, requirePermission('orders.view'), async (req, res) => {
  let orderRow;
  try {
    const { rows } = await query(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 LIMIT 1`,
      [req.params.id]
    );
    orderRow = rows[0];
  } catch (error) {
    return res.status(404).json({ error: error.message });
  }

  if (!orderRow) return res.status(404).json({ error: 'Order not found' });

  const [orderWithItems] = await attachOrderItems([orderRow]);

  const safeTableQuery = async (tableKey) => {
    const sql = SAFE_ORDER_CHILD_QUERIES[tableKey];
    if (!sql) return [];
    try {
      const { rows } = await query(sql, [req.params.id]);
      return rows ?? [];
    } catch {
      return [];
    }
  };

  const [timelineRes, returns, paymentAttempts, refunds, shipments] = await Promise.all([
    query(
      `SELECT id, actor_email, action, details, created_at
       FROM audit_logs
       WHERE entity_type = 'order'
         AND entity_id = $1
         AND action = ANY($2::text[])
       ORDER BY created_at ASC`,
      [req.params.id, ['status_change', 'payment_status_change', 'status_override']]
    ).catch(() => ({ rows: [] })),
    safeTableQuery('returns'),
    safeTableQuery('payment_attempts'),
    safeTableQuery('refunds'),
    safeTableQuery('shipments'),
  ]);

  let trackingEvents = [];
  if (shipments.length > 0) {
    try {
      const { rows: te } = await query(
        `SELECT * FROM tracking_events
         WHERE shipment_id = ANY($1::uuid[])
         ORDER BY event_time ASC`,
        [shipments.map((s) => s.id)]
      );
      trackingEvents = te ?? [];
    } catch {
      trackingEvents = [];
    }
  }

  const refundedTotal =
    returns.filter((r) => r.status === 'refunded').reduce((sum, r) => sum + Number(r.refund_amount || 0), 0) +
    refunds.filter((r) => r.status === 'processed' || r.status === 'completed').reduce((sum, r) => sum + Number(r.amount || 0), 0);

  res.json({
    order: decorateOrder(orderWithItems),
    timeline: timelineRes.rows || [],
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

  try {
    const order = await withTransaction(async (client) => {
      const { rows: orderRows } = await client.query(
        `INSERT INTO orders (
           order_number, customer_id, customer_name, customer_email, customer_phone,
           shipping_address, subtotal, shipping_fee, total, notes
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
         RETURNING *`,
        [
          generateOrderNumber(),
          customer_id || null,
          customer_name,
          customer_email || null,
          customer_phone || null,
          shipping_address != null ? JSON.stringify(shipping_address) : null,
          subtotal,
          shipping_fee || 0,
          total,
          notes || null,
        ]
      );
      const createdOrder = orderRows[0];

      for (const item of items) {
        await client.query(
          `INSERT INTO order_items (
             order_id, variant_id, product_name, variant_label, quantity, unit_price, line_total
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            createdOrder.id,
            item.variant_id || null,
            item.product_name,
            item.variant_label || null,
            item.quantity,
            item.unit_price,
            item.unit_price * item.quantity,
          ]
        );
      }

      for (const item of items) {
        if (!item.variant_id) continue;
        const { rows: variantRows } = await client.query(
          'SELECT stock_quantity FROM product_variants WHERE id = $1 LIMIT 1',
          [item.variant_id]
        );
        const variant = variantRows[0];
        if (!variant) continue;
        await client.query(
          'UPDATE product_variants SET stock_quantity = $1 WHERE id = $2',
          [Math.max(0, Number(variant.stock_quantity || 0) - Number(item.quantity || 0)), item.variant_id]
        );
      }

      return createdOrder;
    });

    res.status(201).json({ order });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { status, tracking_number, courier, notes, payment_status, override, override_reason } = req.body;

  if (status && !STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}` });
  }
  if (payment_status && !PAYMENT_STATUSES.includes(payment_status)) {
    return res.status(400).json({ error: `payment_status must be one of: ${PAYMENT_STATUSES.join(', ')}` });
  }

  let before;
  try {
    const { rows: beforeRows } = await query(
      'SELECT id, status, payment_status, order_number FROM orders WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    if (!beforeRows[0]) return res.status(404).json({ error: 'Order not found' });

    const { rows: itemRows } = await query(
      'SELECT variant_id, quantity FROM order_items WHERE order_id = $1',
      [req.params.id]
    );
    before = { ...beforeRows[0], order_items: itemRows };
  } catch {
    return res.status(404).json({ error: 'Order not found' });
  }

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

  const nowIso = new Date().toISOString();
  const patchEntries = [['updated_at', nowIso]];
  if (status !== undefined) patchEntries.push(['status', status]);
  if (tracking_number !== undefined) patchEntries.push(['tracking_number', tracking_number]);
  if (courier !== undefined) patchEntries.push(['courier', courier]);
  if (notes !== undefined) patchEntries.push(['notes', notes]);
  if (payment_status !== undefined) patchEntries.push(['payment_status', payment_status]);
  if (status === 'shipped') patchEntries.push(['shipped_at', nowIso]);
  if (status === 'delivered') patchEntries.push(['delivered_at', nowIso]);

  const setClauses = patchEntries.map(([col], idx) => `${col} = $${idx + 1}`);
  const params = patchEntries.map(([, val]) => val);
  params.push(req.params.id);

  let updatedRow;
  try {
    const { rows } = await query(
      `UPDATE orders
       SET ${setClauses.join(', ')}
       WHERE id = $${params.length}
       RETURNING ${ORDER_COLUMNS}`,
      params
    );
    updatedRow = rows[0];
    if (!updatedRow) return res.status(404).json({ error: 'Order not found' });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const [orderWithItems] = await attachOrderItems([updatedRow]);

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

  res.json({ order: decorateOrder(orderWithItems) });
});

export default router;
