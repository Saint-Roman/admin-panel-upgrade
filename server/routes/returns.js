import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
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

router.get('/', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('returns')
    .select(
      '*, order:orders!returns_order_id_fkey(id, order_number, customer_name, total, payment_method, payment_status, razorpay_payment_id), order_item:order_items(id, variant_id, product_name, variant_label, unit_price, quantity)'
    )
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ returns: data || [], transitions: NEXT_RETURN_STATUSES });
});

router.post('/', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { order_id, order_item_id, quantity, reason, notes } = req.body;

  if (!order_id || !order_item_id || !quantity) {
    return res.status(400).json({ error: 'order_id, order_item_id, and quantity are required' });
  }

  const { data: item, error: itemError } = await supabaseAdmin
    .from('order_items')
    .select('unit_price, quantity')
    .eq('id', order_item_id)
    .single();

  if (itemError || !item) return res.status(404).json({ error: itemError?.message || 'Order item not found' });

  const qty = Math.max(1, Number(quantity));
  if (qty > item.quantity) {
    return res.status(400).json({ error: `Return quantity (${qty}) cannot exceed ordered quantity (${item.quantity})` });
  }

  const { data, error } = await supabaseAdmin
    .from('returns')
    .insert({
      order_id,
      order_item_id,
      quantity: qty,
      reason: reason || null,
      notes: notes || null,
      refund_amount: Math.round(Number(item.unit_price) * qty * 100) / 100,
      qc_status: 'pending',
    })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'return_created',
    entityType: 'return',
    entityId: data.id,
    details: { order_id, order_item_id, quantity: qty, reason },
  });

  res.status(201).json({ return: data });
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

  const { data: existing, error: fetchError } = await supabaseAdmin
    .from('returns')
    .select(
      '*, order:orders!returns_order_id_fkey(id, order_number, total, payment_method, payment_status, razorpay_payment_id), order_item:order_items(id, variant_id, product_name, variant_label)'
    )
    .eq('id', req.params.id)
    .single();

  if (fetchError || !existing) return res.status(404).json({ error: fetchError?.message || 'Return not found' });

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
    const { data: replacement, error: repErr } = await supabaseAdmin
      .from('product_variants')
      .select('id, stock_quantity, reserved_quantity')
      .eq('id', targetVariantId)
      .single();
    if (repErr || !replacement) return res.status(404).json({ error: 'Replacement variant not found' });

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

      const { data: refundRow } = await supabaseAdmin
        .from('refunds')
        .insert({
          order_id: order.id,
          return_id: existing.id,
          gateway: order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
          gateway_refund_id: gatewayRefund?.id || null,
          amount: refundAmount,
          amount_paise: Math.round(refundAmount * 100),
          reason: existing.reason || 'Return refunded',
          status: refundStatus,
          approval_status: needsApproval ? 'pending' : 'not_required',
          requested_by: req.user.email,
          idempotency_key: `return-refund-${existing.id}`,
          raw_response: gatewayRefund,
        })
        .select('id')
        .single();

      if (refundRow?.id) patch.refund_id = refundRow.id;
      patch.approval_status = needsApproval ? 'pending' : 'not_required';

      // Sync parent order payment_status & status
      const isFullRefund = refundAmount >= Number(order.total || 0);
      await supabaseAdmin
        .from('orders')
        .update({
          payment_status: refundStatus === 'processed' ? (isFullRefund ? 'refunded' : 'partially_refunded') : order.payment_status,
          status: refundStatus === 'processed' && isFullRefund ? 'refund_completed' : 'refund_initiated',
          updated_at: new Date().toISOString(),
        })
        .eq('id', order.id);
    }
  }

  const { data, error } = await supabaseAdmin
    .from('returns')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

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
});

export default router;
