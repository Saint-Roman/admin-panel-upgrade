import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { optionalPermission } from '../lib/razorpay.js';

const router = Router();

const SETTLEMENT_PATCH_COLUMNS = new Set(['status', 'utr', 'discrepancy_amount', 'notes', 'updated_at']);
const COD_REMITTANCE_PATCH_COLUMNS = new Set([
  'status',
  'received_amount',
  'shortage_amount',
  'utr',
  'notes',
  'updated_at',
]);

function buildUpdateSet(patch, allowedColumns, startIndex = 1) {
  const clauses = [];
  const values = [];
  let idx = startIndex;
  for (const [col, val] of Object.entries(patch)) {
    if (!allowedColumns.has(col)) continue;
    clauses.push(`${col} = $${idx++}`);
    values.push(val);
  }
  return { setSql: clauses.join(', '), values, nextIndex: idx };
}

// Revenue Bridge + Contribution Margin (Fixes the double-deduction bug: never both excludes
// refund_completed orders from revenue AND subtracts refunded returns for those same orders).
router.get('/summary', requireAuth, optionalPermission('finance.view'), async (req, res) => {
  const { date_from, date_to } = req.query;

  const orderWhere = [];
  const orderParams = [];
  if (date_from) {
    orderParams.push(date_from);
    orderWhere.push(`created_at >= $${orderParams.length}`);
  }
  if (date_to) {
    orderParams.push(`${date_to}T23:59:59.999Z`);
    orderWhere.push(`created_at <= $${orderParams.length}`);
  }
  const orderWhereSql = orderWhere.length > 0 ? `WHERE ${orderWhere.join(' AND ')}` : '';

  try {
    const [
      { rows: orders },
      { rows: orderItems },
      { rows: returns },
      { rows: refundRows },
      { rows: settlements },
      { rows: codRemittances },
    ] = await Promise.all([
      query(
        `SELECT id, order_number, status, payment_method, payment_status, subtotal,
                discount_amount, shipping_fee, tax_amount, total, created_at
         FROM orders
         ${orderWhereSql}`,
        orderParams
      ),
      query(
        `SELECT oi.order_id, oi.quantity, oi.unit_price, oi.line_total,
           CASE WHEN pv.id IS NOT NULL THEN json_build_object(
             'product', CASE WHEN p.id IS NOT NULL THEN json_build_object('cost_price', p.cost_price) ELSE NULL END
           ) ELSE NULL END AS variant
         FROM order_items oi
         LEFT JOIN product_variants pv ON pv.id = oi.variant_id
         LEFT JOIN products p ON p.id = pv.product_id`
      ),
      query('SELECT id, order_id, status, refund_amount FROM returns'),
      query('SELECT id, order_id, return_id, amount, status FROM refunds'),
      query('SELECT * FROM settlement_batches ORDER BY settlement_date DESC'),
      query('SELECT * FROM cod_remittances ORDER BY remittance_date DESC'),
    ]);

    const orderList = orders || [];
    const orderIds = new Set(orderList.map((o) => o.id));

    // 1. Revenue Bridge (zero double-deduction)
    const gmv = orderList.reduce((s, o) => s + Number(o.subtotal || o.total || 0), 0);
    const cancelledOrders = orderList.filter((o) => o.status === 'cancelled');
    const cancellations = cancelledOrders.reduce((s, o) => s + Number(o.subtotal || o.total || 0), 0);
    const nonCancelledOrders = orderList.filter((o) => o.status !== 'cancelled');
    const discounts = nonCancelledOrders.reduce((s, o) => s + Number(o.discount_amount || 0), 0);
    const shippingCollected = nonCancelledOrders.reduce((s, o) => s + Number(o.shipping_fee || 0), 0);
    const taxCollected = nonCancelledOrders.reduce((s, o) => s + Number(o.tax_amount || 0), 0);

    // Deduplicated refunds:
    // Prefer processed rows from `refunds` table per order; for legacy refunded returns without a
    // `refunds` row, include their `refund_amount`. NEVER exclude `refund_completed` from GMV AND
    // subtract refunds again!
    const refundedByOrder = new Map();
    for (const r of refundRows || []) {
      if (!orderIds.has(r.order_id)) continue;
      if (r.status === 'processed' || r.status === 'initiated') {
        refundedByOrder.set(r.order_id, (refundedByOrder.get(r.order_id) || 0) + Number(r.amount || 0));
      }
    }
    const ordersWithExplicitRefunds = new Set(refundedByOrder.keys());
    for (const ret of returns || []) {
      if (!orderIds.has(ret.order_id)) continue;
      if (ret.status === 'refunded' && !ordersWithExplicitRefunds.has(ret.order_id)) {
        refundedByOrder.set(ret.order_id, (refundedByOrder.get(ret.order_id) || 0) + Number(ret.refund_amount || 0));
      }
    }
    // If an order is marked refund_completed directly without a refund/return row, count its total once
    for (const o of nonCancelledOrders) {
      if (o.status === 'refund_completed' && !refundedByOrder.has(o.id)) {
        refundedByOrder.set(o.id, Number(o.total || 0));
      }
    }

    const totalRefunds = Math.round([...refundedByOrder.values()].reduce((s, v) => s + v, 0) * 100) / 100;
    const grossAfterCancellations = Math.round((gmv - cancellations) * 100) / 100;
    const netRevenue = Math.max(0, Math.round((grossAfterCancellations - discounts - totalRefunds) * 100) / 100);

    // 2. Operational Contribution Margin
    const itemsByOrder = new Map();
    for (const item of orderItems || []) {
      if (!orderIds.has(item.order_id)) continue;
      const list = itemsByOrder.get(item.order_id) || [];
      list.push(item);
      itemsByOrder.set(item.order_id, list);
    }

    let cogs = 0;
    let paymentFees = 0;
    let forwardShippingCost = 0;
    let reverseLogisticsCost = 0;

    for (const o of nonCancelledOrders) {
      if (o.status !== 'refund_completed') {
        for (const item of itemsByOrder.get(o.id) || []) {
          cogs += Number(item.variant?.product?.cost_price || 0) * Number(item.quantity || 0);
        }
      }
      if (o.payment_method === 'razorpay' && o.payment_status === 'paid') {
        paymentFees += Number(o.total || 0) * 0.02;
      }
      forwardShippingCost += Number(o.shipping_fee || 0);
      if (o.status === 'returned') {
        reverseLogisticsCost += Number(o.shipping_fee || 80); // variable reverse logistics estimate
      }
    }

    // Use actual gateway fees from settlement_batches when recorded
    const recordedSettlementFees = (settlements || []).reduce(
      (s, b) => s + Number(b.fees || 0) + Number(b.tax_on_fees || 0),
      0
    );
    if (recordedSettlementFees > 0) paymentFees = recordedSettlementFees;

    cogs = Math.round(cogs * 100) / 100;
    paymentFees = Math.round(paymentFees * 100) / 100;
    forwardShippingCost = Math.round(forwardShippingCost * 100) / 100;
    reverseLogisticsCost = Math.round(reverseLogisticsCost * 100) / 100;

    const grossMargin = Math.round((netRevenue - cogs) * 100) / 100;
    const contributionBeforeMarketing = Math.round(
      (netRevenue - cogs - paymentFees - forwardShippingCost - reverseLogisticsCost) * 100
    ) / 100;

    const ordersByStatus = {};
    for (const order of orderList) {
      ordersByStatus[order.status] = (ordersByStatus[order.status] || 0) + 1;
    }

    const qualifyingOrderCount = nonCancelledOrders.filter((o) => o.status !== 'refund_completed').length;

    res.json({
      // Backwards-compatible fields
      totalRevenue: grossAfterCancellations,
      totalRefunds,
      netRevenue,
      orderCount: orderList.length,
      averageOrderValue: qualifyingOrderCount > 0 ? Math.round((netRevenue / qualifyingOrderCount) * 100) / 100 : 0,
      pendingReturns: (returns || []).filter((r) => !['refunded', 'rejected', 'exchanged'].includes(r.status)).length,
      ordersByStatus,
      // Detailed Revenue Bridge & Unit Economics
      revenueBridge: {
        gmv: Math.round(gmv * 100) / 100,
        cancellations: Math.round(cancellations * 100) / 100,
        discounts: Math.round(discounts * 100) / 100,
        refunds: totalRefunds,
        netSales: netRevenue,
        shippingCollected: Math.round(shippingCollected * 100) / 100,
        taxCollected: Math.round(taxCollected * 100) / 100,
      },
      contribution: {
        netSales: netRevenue,
        cogs,
        grossMargin,
        grossMarginPct: netRevenue > 0 ? Math.round((grossMargin / netRevenue) * 1000) / 10 : 0,
        paymentFees,
        forwardShippingCost,
        reverseLogisticsCost,
        contributionBeforeMarketing,
        contributionPct: netRevenue > 0 ? Math.round((contributionBeforeMarketing / netRevenue) * 1000) / 10 : 0,
      },
      reconciliation: {
        settlements: settlements || [],
        codRemittances: codRemittances || [],
      },
      refreshedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Gateway Settlement Batches ----
router.post('/settlements', requireAuth, optionalPermission('finance.edit'), async (req, res) => {
  const { settlement_id, settlement_date, gateway, gross_amount, fees, tax_on_fees, net_amount, utr, status, matched_orders_count, discrepancy_amount, notes } = req.body;
  if (!settlement_id) return res.status(400).json({ error: 'settlement_id is required' });

  try {
    const { rows } = await query(
      `INSERT INTO settlement_batches (
         gateway, settlement_id, settlement_date, gross_amount, fees, tax_on_fees,
         net_amount, utr, status, matched_orders_count, discrepancy_amount, notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        gateway || 'razorpay',
        settlement_id,
        settlement_date || new Date().toISOString().slice(0, 10),
        Number(gross_amount) || 0,
        Number(fees) || 0,
        Number(tax_on_fees) || 0,
        Number(net_amount) || 0,
        utr || null,
        status || 'pending',
        Number(matched_orders_count) || 0,
        Number(discrepancy_amount) || 0,
        notes || null,
      ]
    );
    const data = rows[0];

    logAudit({
      actorEmail: req.user.email,
      action: 'settlement_recorded',
      entityType: 'settlement_batch',
      entityId: data.id,
      details: { settlement_id, net_amount, status },
    });

    res.status(201).json({ settlement: data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/settlements/:id', requireAuth, optionalPermission('finance.edit'), async (req, res) => {
  const { status, utr, discrepancy_amount, notes } = req.body;
  const patch = {
    ...(status ? { status } : {}),
    ...(utr !== undefined ? { utr } : {}),
    ...(discrepancy_amount !== undefined ? { discrepancy_amount: Number(discrepancy_amount) || 0 } : {}),
    ...(notes !== undefined ? { notes } : {}),
    updated_at: new Date().toISOString(),
  };

  try {
    const { setSql, values, nextIndex } = buildUpdateSet(patch, SETTLEMENT_PATCH_COLUMNS);
    values.push(req.params.id);
    const { rows } = await query(
      `UPDATE settlement_batches SET ${setSql} WHERE id = $${nextIndex} RETURNING *`,
      values
    );
    if (!rows[0]) return res.status(400).json({ error: 'Settlement batch not found' });
    res.json({ settlement: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- COD Courier Remittances ----
router.post('/cod-remittances', requireAuth, optionalPermission('finance.edit'), async (req, res) => {
  const { courier, remittance_id, remittance_date, expected_amount, received_amount, utr, status, notes } = req.body;
  if (!courier || !remittance_id) return res.status(400).json({ error: 'courier and remittance_id are required' });

  const expected = Number(expected_amount) || 0;
  const received = Number(received_amount) || 0;
  const shortage = Math.max(0, Math.round((expected - received) * 100) / 100);

  try {
    const { rows } = await query(
      `INSERT INTO cod_remittances (
         courier, remittance_id, remittance_date, expected_amount, received_amount,
         shortage_amount, utr, status, notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        courier,
        remittance_id,
        remittance_date || new Date().toISOString().slice(0, 10),
        expected,
        received,
        shortage,
        utr || null,
        status || (shortage > 0 ? 'discrepancy' : 'reconciled'),
        notes || null,
      ]
    );
    const data = rows[0];

    logAudit({
      actorEmail: req.user.email,
      action: 'cod_remittance_recorded',
      entityType: 'cod_remittance',
      entityId: data.id,
      details: { courier, remittance_id, expected, received, shortage },
    });

    res.status(201).json({ remittance: data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/cod-remittances/:id', requireAuth, optionalPermission('finance.edit'), async (req, res) => {
  const { status, received_amount, utr, notes } = req.body;
  try {
    const { rows: existingRows } = await query(
      'SELECT expected_amount, received_amount FROM cod_remittances WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const existing = existingRows[0] || null;

    const received = received_amount !== undefined ? Number(received_amount) : Number(existing?.received_amount || 0);
    const expected = Number(existing?.expected_amount || 0);
    const shortage = Math.max(0, Math.round((expected - received) * 100) / 100);

    const patch = {
      ...(status ? { status } : {}),
      received_amount: received,
      shortage_amount: shortage,
      ...(utr !== undefined ? { utr } : {}),
      ...(notes !== undefined ? { notes } : {}),
      updated_at: new Date().toISOString(),
    };

    const { setSql, values, nextIndex } = buildUpdateSet(patch, COD_REMITTANCE_PATCH_COLUMNS);
    values.push(req.params.id);
    const { rows } = await query(
      `UPDATE cod_remittances SET ${setSql} WHERE id = $${nextIndex} RETURNING *`,
      values
    );
    if (!rows[0]) return res.status(400).json({ error: 'COD remittance not found' });
    res.json({ remittance: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- GST Invoice Register (for CSV export & finance audit) ----
router.get('/gst-register', requireAuth, optionalPermission('finance.view'), async (req, res) => {
  const { date_from, date_to } = req.query;
  const conditions = [`o.status NOT IN ('cancelled', 'refund_completed')`];
  const params = [];

  if (date_from) {
    params.push(date_from);
    conditions.push(`o.created_at >= $${params.length}`);
  }
  if (date_to) {
    params.push(`${date_to}T23:59:59.999Z`);
    conditions.push(`o.created_at <= $${params.length}`);
  }

  try {
    const { rows: data } = await query(
      `SELECT o.order_number, o.created_at, o.status, o.customer_name, o.shipping_address,
              o.payment_method, o.payment_status, o.subtotal, o.discount_amount, o.shipping_fee,
              o.tax_amount, o.total,
              COALESCE(
                (SELECT json_agg(json_build_object(
                  'product_name', oi.product_name,
                  'sku', oi.sku,
                  'hsn_code', oi.hsn_code,
                  'gst_percent', oi.gst_percent,
                  'gst_amount', oi.gst_amount,
                  'quantity', oi.quantity,
                  'line_total', oi.line_total,
                  'product_variants', CASE WHEN pv.id IS NOT NULL THEN json_build_object(
                    'products', CASE WHEN p.id IS NOT NULL THEN json_build_object(
                      'hsn_code', p.hsn_code,
                      'gst_percent', p.gst_percent
                    ) ELSE NULL END
                  ) ELSE NULL END
                ))
                FROM order_items oi
                LEFT JOIN product_variants pv ON pv.id = oi.variant_id
                LEFT JOIN products p ON p.id = pv.product_id
                WHERE oi.order_id = o.id),
                '[]'::json
              ) AS order_items
       FROM orders o
       WHERE ${conditions.join(' AND ')}
       ORDER BY o.created_at DESC`,
      params
    );

    const rows = [];
    for (const order of data || []) {
      const state = order.shipping_address?.state || order.shipping_address?.district || '—';
      for (const item of order.order_items || []) {
        const gstRate = Number(item.gst_percent ?? item.product_variants?.products?.gst_percent ?? 0);
        const lineTotal = Number(item.line_total || 0);
        const gstAmt =
          item.gst_amount != null && Number(item.gst_amount) > 0
            ? Number(item.gst_amount)
            : gstRate > 0
              ? Math.round((lineTotal * gstRate / (100 + gstRate)) * 100) / 100
              : 0;
        const taxable = Math.max(0, Math.round((lineTotal - gstAmt) * 100) / 100);
        const halfGst = Math.round((gstAmt / 2) * 100) / 100;

        rows.push({
          invoice_number: order.order_number,
          invoice_date: new Date(order.created_at).toISOString().slice(0, 10),
          customer_name: order.customer_name,
          state,
          product_name: item.product_name,
          hsn_code: item.hsn_code || item.product_variants?.products?.hsn_code || '—',
          quantity: item.quantity,
          taxable_value: taxable,
          gst_percent: gstRate,
          cgst: halfGst,
          sgst: halfGst,
          total_gst: gstAmt,
          line_total: lineTotal,
          payment_method: order.payment_method || 'cod',
        });
      }
    }

    res.json({ rows, generatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
