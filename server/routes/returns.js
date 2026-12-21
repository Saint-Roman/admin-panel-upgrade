import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import {
  isRazorpayConfigured,
  getRefundApprovalThreshold,
  createRazorpayRefund,
  safeReserveStock,
  safeRecordReturnDisposition,
  optionalPermission,
} from '../lib/razorpay.js';

const router = Router();

const STATUSES = ['requested', 'approved', 'picked_up', 'received', 'inspecting', 'refunded', 'exchanged', 'rejected'];
const TERMINAL_STATUSES = new Set(['refunded', 'exchanged', 'rejected']);

// Strict return state machine — blocks transitioning out of terminal states and prevents double-restock.
const NEXT_RETURN_STATUSES = {
  requested: ['approved', 'rejected'],
  approved: ['picked_up', 'received', 'rejected'],
  picked_up: ['received', 'inspecting'],
  received: ['inspecting'],
  inspecting: ['refunded', 'exchanged', 'rejected'],
  refunded: [],
  exchanged: [],
  rejected: [],
};

const VALID_DISPOSITIONS = ['restock', 'quarantine', 'damaged'];

const RETURN_PATCH_COLUMNS = new Set([
  'updated_at',
  'status',
  'notes',
  'qc_status',
  'qc_notes',
  'hygiene_seal_intact',
  'disposition',
  'exchange_variant_id',
  'restocked_at',
  'refund_id',
  'approval_status',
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

router.get('/', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT r.*,
         CASE WHEN o.id IS NOT NULL THEN json_build_object(
           'id', o.id,
           'order_number', o.order_number,
           'customer_name', o.customer_name,
           'total', o.total,
           'payment_method', o.payment_method,
           'payment_status', o.payment_status,
           'razorpay_payment_id', o.razorpay_payment_id
         ) ELSE NULL END AS "order",
         CASE WHEN oi.id IS NOT NULL THEN json_build_object(
           'id', oi.id,
           'variant_id', oi.variant_id,
           'product_name', oi.product_name,
           'variant_label', oi.variant_label,
           'unit_price', oi.unit_price,
           'quantity', oi.quantity
         ) ELSE NULL END AS order_item
       FROM returns r
       LEFT JOIN orders o ON o.id = r.order_id
       LEFT JOIN order_items oi ON oi.id = r.order_item_id
       ORDER BY r.created_at DESC`
    );
    res.json({ returns: rows || [], transitions: NEXT_RETURN_STATUSES });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { order_id, order_item_id, quantity, reason, notes } = req.body;

  if (!order_id || !order_item_id || !quantity) {
    return res.status(400).json({ error: 'order_id, order_item_id, and quantity are required' });
  }

  let item = null;
  try {
    const { rows } = await query(
      'SELECT unit_price, quantity FROM order_items WHERE id = $1 LIMIT 1',
      [order_item_id]
    );
    item = rows[0] || null;
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Order item not found' });
  }

  if (!item) return res.status(404).json({ error: 'Order item not found' });

  const qty = Math.max(1, Number(quantity));
  if (qty > item.quantity) {
    return res.status(400).json({ error: `Return quantity (${qty}) cannot exceed ordered quantity (${item.quantity})` });
  }

  try {
    const { rows } = await query(
      `INSERT INTO returns (order_id, order_item_id, quantity, reason, notes, refund_amount, qc_status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       RETURNING *`,
      [
        order_id,
        order_item_id,
        qty,
        reason || null,
        notes || null,
        Math.round(Number(item.unit_price) * qty * 100) / 100,
      ]
    );
    const data = rows[0];

    logAudit({
      actorEmail: req.user.email,
      action: 'return_created',
      entityType: 'return',
      entityId: data.id,
      details: { order_id, order_item_id, quantity: qty, reason },
    });

    res.status(201).json({ return: data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Strict state-machine update with item-level QC, hygiene seal check, single-execution disposition,
// exchange stock reservation, and Razorpay/order refund sync.
router.put('/:id', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const {
    status,
    notes,
    qc_status,
    qc_notes,
    hygiene_seal_intact,
    disposition,
    exchange_variant_id,
  } = req.body;

  if (status && !STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}` });
  }
  if (disposition && !VALID_DISPOSITIONS.includes(disposition)) {
    return res.status(400).json({ error: `disposition must be one of: ${VALID_DISPOSITIONS.join(', ')}` });
  }

  let existing = null;
  try {
    const { rows } = await query(
      `SELECT r.*,
         CASE WHEN o.id IS NOT NULL THEN json_build_object(
           'id', o.id,
           'order_number', o.order_number,
           'total', o.total,
           'payment_method', o.payment_method,
           'payment_status', o.payment_status,
           'razorpay_payment_id', o.razorpay_payment_id
         ) ELSE NULL END AS "order",
         CASE WHEN oi.id IS NOT NULL THEN json_build_object(
           'id', oi.id,
           'variant_id', oi.variant_id,
           'product_name', oi.product_name,
           'variant_label', oi.variant_label
         ) ELSE NULL END AS order_item
       FROM returns r
       LEFT JOIN orders o ON o.id = r.order_id
       LEFT JOIN order_items oi ON oi.id = r.order_item_id
       WHERE r.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    existing = rows[0] || null;
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Return not found' });
  }

  if (!existing) return res.status(404).json({ error: 'Return not found' });

  // Enforce strict state machine — never allow leaving terminal states
  const isStatusChanging = status !== undefined && status !== existing.status;
  if (isStatusChanging) {
    if (TERMINAL_STATUSES.has(existing.status)) {
      return res.status(400).json({
        error: `Return is already in terminal state "${existing.status}" and cannot transition to "${status}"`,
      });
    }
    const allowed = NEXT_RETURN_STATUSES[existing.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        error: `Invalid transition from "${existing.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
      });
    }
  }

  // Hygiene & QC guard: never allow restocking if hygiene seal is broken or QC failed
  const effectiveHygiene = hygiene_seal_intact !== undefined ? Boolean(hygiene_seal_intact) : existing.hygiene_seal_intact;
  const effectiveQcStatus = qc_status || existing.qc_status || 'pending';
  let effectiveDisposition = disposition || existing.disposition || null;
  if (effectiveDisposition === 'restock' && (effectiveHygiene === false || effectiveQcStatus === 'failed')) {
    return res.status(400).json({
      error: 'Items with broken hygiene seal or failed QC cannot be restocked. Choose quarantine or damaged.',
    });
  }

  // Exchange flow: verify and reserve replacement variant stock before transitioning to exchanged
  if (isStatusChanging && status === 'exchanged') {
    const targetVariantId = exchange_variant_id || existing.exchange_variant_id;
    if (!targetVariantId) {
      return res.status(400).json({ error: 'Select a replacement variant (exchange_variant_id) for an exchange' });
    }
    let replacement = null;
    try {
      const { rows } = await query(
        'SELECT id, stock_quantity, reserved_quantity FROM product_variants WHERE id = $1 LIMIT 1',
        [targetVariantId]
      );
      replacement = rows[0] || null;
    } catch {
      return res.status(404).json({ error: 'Replacement variant not found' });
    }
    if (!replacement) return res.status(404).json({ error: 'Replacement variant not found' });

    const available = Number(replacement.stock_quantity || 0) - Number(replacement.reserved_quantity || 0);
    if (available < existing.quantity) {
      return res.status(400).json({
        error: `Insufficient replacement stock: only ${available} available (need ${existing.quantity})`,
      });
    }
    await safeReserveStock([{ variant_id: targetVariantId, quantity: existing.quantity }], existing.order_id);
  }

  const patch = { updated_at: new Date().toISOString() };
  if (status !== undefined) patch.status = status;
  if (notes !== undefined) patch.notes = notes;
  if (qc_status !== undefined) patch.qc_status = qc_status;
  if (qc_notes !== undefined) patch.qc_notes = qc_notes;
  if (hygiene_seal_intact !== undefined) patch.hygiene_seal_intact = Boolean(hygiene_seal_intact);
  if (effectiveDisposition) patch.disposition = effectiveDisposition;
  if (exchange_variant_id !== undefined) patch.exchange_variant_id = exchange_variant_id || null;

  // Single-execution inventory disposition (guarded by !existing.restocked_at to eliminate double-restock)
  const shouldApplyDisposition =
    !existing.restocked_at &&
    isStatusChanging &&
    (status === 'refunded' || status === 'exchanged') &&
    existing.order_item?.variant_id;

  if (shouldApplyDisposition) {
    const finalDisp = effectiveDisposition || (effectiveHygiene === false || effectiveQcStatus === 'failed' ? 'quarantine' : 'restock');
    patch.disposition = finalDisp;
    patch.restocked_at = new Date().toISOString();

    await safeRecordReturnDisposition({
      variantId: existing.order_item.variant_id,
      quantity: existing.quantity,
      disposition: finalDisp,
      returnId: existing.id,
      actorId: req.user.id,
    });
  }

  // Refund flow: create refund record (and trigger Razorpay if prepaid & configured), sync parent order
  let refundWarning = null;
  if (isStatusChanging && status === 'refunded') {
    const refundAmount = Math.round(Number(existing.refund_amount || 0) * 100) / 100;
    const order = existing.order;

    if (order && refundAmount > 0) {
      const threshold = getRefundApprovalThreshold();
      const needsApproval = refundAmount > threshold;
      let gatewayRefund = null;
      let refundStatus = needsApproval ? 'pending_approval' : 'processed';

      if (!needsApproval && order.payment_method === 'razorpay' && order.razorpay_payment_id) {
        if (isRazorpayConfigured()) {
          try {
            gatewayRefund = await createRazorpayRefund({
              paymentId: order.razorpay_payment_id,
              amountPaise: Math.round(refundAmount * 100),
              notes: { return_id: existing.id, order_number: order.order_number },
            });
            refundStatus = gatewayRefund.status === 'processed' ? 'processed' : 'initiated';
          } catch (gwErr) {
            refundStatus = 'failed';
            refundWarning = `Razorpay refund failed: ${gwErr.message}`;
          }
        } else {
          refundStatus = 'initiated';
          refundWarning = 'Razorpay not configured — refund recorded for manual payout';
        }
      }

      let refundRow = null;
      try {
        const { rows: refundRows } = await query(
          `INSERT INTO refunds (
             order_id, return_id, gateway, gateway_refund_id, amount, amount_paise,
             reason, status, approval_status, requested_by, idempotency_key, raw_response
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING id`,
          [
            order.id,
            existing.id,
            order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
            gatewayRefund?.id || null,
            refundAmount,
            Math.round(refundAmount * 100),
            existing.reason || 'Return refunded',
            refundStatus,
            needsApproval ? 'pending' : 'not_required',
            req.user.email,
            `return-refund-${existing.id}`,
            gatewayRefund != null ? JSON.stringify(gatewayRefund) : null,
          ]
        );
        refundRow = refundRows[0] || null;
      } catch {
        refundRow = null;
      }

      if (refundRow?.id) patch.refund_id = refundRow.id;
      patch.approval_status = needsApproval ? 'pending' : 'not_required';

      // Sync parent order payment_status & status
      const isFullRefund = refundAmount >= Number(order.total || 0);
      await query(
        `UPDATE orders
         SET payment_status = $1, status = $2, updated_at = $3
         WHERE id = $4`,
        [
          refundStatus === 'processed' ? (isFullRefund ? 'refunded' : 'partially_refunded') : order.payment_status,
          refundStatus === 'processed' && isFullRefund ? 'refund_completed' : 'refund_initiated',
          new Date().toISOString(),
          order.id,
        ]
      );
    }
  }

  try {
    const { setSql, values, nextIndex } = buildUpdateSet(patch, RETURN_PATCH_COLUMNS);
    values.push(req.params.id);
    const { rows } = await query(
      `UPDATE returns SET ${setSql} WHERE id = $${nextIndex} RETURNING *`,
      values
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Return not found' });

    if (isStatusChanging) {
      logAudit({
        actorEmail: req.user.email,
        action: status === 'refunded' ? 'refund' : 'return_status_change',
        entityType: 'return',
        entityId: req.params.id,
        details: {
          old_status: existing.status,
          new_status: status,
          qc_status: patch.qc_status ?? existing.qc_status,
          disposition: patch.disposition ?? existing.disposition,
          hygiene_seal_intact: patch.hygiene_seal_intact ?? existing.hygiene_seal_intact,
          refund_amount: existing.refund_amount,
          order_id: existing.order_id,
        },
      });
    }

    res.json({ return: data, warning: refundWarning });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
