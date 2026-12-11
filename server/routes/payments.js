import { Router } from 'express';
import crypto from 'node:crypto';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { requireCustomer } from './customer.js';
import { logAudit } from '../lib/audit.js';
import {
  isRazorpayConfigured,
  getPublicRazorpayConfig,
  getRefundApprovalThreshold,
  createRazorpayOrder,
  verifyPaymentSignature,
  verifyWebhookSignature,
  createRazorpayRefund,
  generateOrderNumber,
  generateConfirmationToken,
  calculateCheckoutPricing,
  incrementCouponUsageAtomic,
  safeReserveStock,
  safeCommitStock,
  safeReleaseStock,
  safeEmitAdminAlert,
  optionalPermission,
} from '../lib/razorpay.js';

const router = Router();

// Public config for storefront checkout (never returns secrets)
router.get('/config', (req, res) => {
  res.json(getPublicRazorpayConfig());
});

// Create DB order (pending) + Razorpay order (integer paise) with server-side totals & stock reservation
router.post('/create-order', requireCustomer, async (req, res) => {
  if (!isRazorpayConfigured()) {
    return res.status(503).json({ error: 'Payment gateway not configured' });
  }

  const { customer_name, customer_email, customer_phone, shipping_address, notes, items, coupon_code } = req.body;
  if (!customer_name || !customer_phone || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Name, phone, and at least one cart item are required' });
  }

  try {
    const pricing = await calculateCheckoutPricing(items, coupon_code);
    const orderNumber = generateOrderNumber();
    const confirmationToken = generateConfirmationToken(orderNumber);
    const amountPaise = Math.round(pricing.total * 100);

    if (amountPaise <= 0) {
      return res.status(400).json({ error: 'Order total must be greater than zero for online payment' });
    }

    // Reserve stock before creating gateway order
    await safeReserveStock(pricing.lineItems, orderNumber);

    let rzpOrder;
    try {
      rzpOrder = await createRazorpayOrder({
        amountPaise,
        currency: 'INR',
        receipt: orderNumber,
        notes: {
          order_number: orderNumber,
          customer_id: req.customer.id,
        },
      });
    } catch (gwErr) {
      await safeReleaseStock(pricing.lineItems, orderNumber, 'razorpay_order_creation_failed');
      return res.status(gwErr.status || 502).json({ error: gwErr.message });
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from('orders')
      .insert({
        order_number: orderNumber,
        customer_id: req.customer.id,
        customer_name,
        customer_email: customer_email || null,
        customer_phone,
        shipping_address: shipping_address || null,
        notes: notes || null,
        subtotal: pricing.subtotal,
        shipping_fee: pricing.shippingFee,
        tax_amount: pricing.taxAmount,
        discount_amount: pricing.discountAmount,
        coupon_code: pricing.appliedCoupon?.code || null,
        total: pricing.total,
        status: 'pending',
        payment_method: 'razorpay',
        payment_status: 'pending',
        razorpay_order_id: rzpOrder.id,
        confirmation_token: confirmationToken,
      })
      .select('id, order_number, total, status, payment_status')
      .single();

    if (orderError) {
      await safeReleaseStock(pricing.lineItems, orderNumber, 'db_order_insert_failed');
      return res.status(500).json({ error: orderError.message });
    }

    const orderItems = pricing.lineItems.map((li) => ({
      order_id: order.id,
      variant_id: li.variant_id,
      sku: li.sku,
      hsn_code: li.hsn_code,
      gst_percent: li.gst_percent,
      gst_amount: li.gst_amount,
      product_name: li.product_name,
      variant_label: li.variant_label,
      quantity: li.quantity,
      unit_price: li.unit_price,
      line_total: li.line_total,
    }));

    const { error: itemsError } = await supabaseAdmin.from('order_items').insert(orderItems);
    if (itemsError) return res.status(500).json({ error: itemsError.message });

    await supabaseAdmin.from('payment_attempts').insert({
      order_id: order.id,
      gateway: 'razorpay',
      gateway_order_id: rzpOrder.id,
      amount: pricing.total,
      amount_paise: amountPaise,
      currency: 'INR',
      status: 'created',
      idempotency_key: `rzp-order-${order.id}`,
      raw_response: rzpOrder,
    });

    if (pricing.appliedCoupon) {
      await incrementCouponUsageAtomic(pricing.appliedCoupon);
    }

    res.status(201).json({
      order: {
        id: order.id,
        order_number: order.order_number,
        total: order.total,
        subtotal: pricing.subtotal,
        shipping_fee: pricing.shippingFee,
        tax_amount: pricing.taxAmount,
        discount_amount: pricing.discountAmount,
      },
      razorpay_order: {
        id: rzpOrder.id,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency,
      },
      key_id: process.env.RAZORPAY_KEY_ID,
      confirmation_token: confirmationToken,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not initiate payment' });
  }
});

// Verify Razorpay checkout signature and confirm order
router.post('/verify', requireCustomer, async (req, res) => {
  if (!isRazorpayConfigured()) {
    return res.status(503).json({ error: 'Payment gateway not configured' });
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing Razorpay payment verification parameters' });
  }

  const valid = verifyPaymentSignature({ razorpay_order_id, razorpay_payment_id, razorpay_signature });
  if (!valid) {
    return res.status(400).json({ error: 'Invalid payment signature' });
  }

  const { data: order, error: orderError } = await supabaseAdmin
    .from('orders')
    .select('id, order_number, customer_id, status, payment_status, confirmation_token, order_items(variant_id, quantity)')
    .eq('razorpay_order_id', razorpay_order_id)
    .maybeSingle();

  if (orderError) return res.status(500).json({ error: orderError.message });
  if (!order) return res.status(404).json({ error: 'Order not found for this payment' });

  // Idempotent: if already paid, do not double-commit stock
  if (order.payment_status !== 'paid') {
    const nextStatus = order.status === 'pending' ? 'confirmed' : order.status;
    await supabaseAdmin
      .from('orders')
      .update({
        status: nextStatus,
        payment_status: 'paid',
        razorpay_payment_id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', order.id);

    await supabaseAdmin
      .from('payment_attempts')
      .update({
        gateway_payment_id: razorpay_payment_id,
        status: 'captured',
        updated_at: new Date().toISOString(),
      })
      .eq('gateway_order_id', razorpay_order_id);

    await safeCommitStock(order.order_items || [], order.id);

    if (order.customer_id) {
      await supabaseAdmin.from('carts').delete().eq('customer_id', order.customer_id);
    }

    logAudit({
      actorEmail: req.customer?.email || 'customer',
      action: 'status_change',
      entityType: 'order',
      entityId: order.id,
      details: {
        order_number: order.order_number,
        old_status: order.status,
        new_status: nextStatus,
        payment_status: 'paid',
        razorpay_payment_id,
        source: 'system',
      },
    });
  }

  res.json({
    verified: true,
    order: {
      id: order.id,
      order_number: order.order_number,
      confirmation_token: order.confirmation_token || generateConfirmationToken(order.order_number),
    },
  });
});

// Razorpay Webhook — verifies x-razorpay-signature over req.rawBody and deduplicates via payment_events
router.post('/webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Razorpay webhook secret not configured' });
  }

  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const verified = verifyWebhookSignature(rawBody, signature);
  if (!verified) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  const payload = req.body || {};
  const eventType = payload.event || 'unknown';
  const eventId =
    req.headers['x-razorpay-event-id'] ||
    crypto.createHash('sha256').update(rawBody).digest('hex');

  const paymentEntity = payload.payload?.payment?.entity || null;
  const refundEntity = payload.payload?.refund?.entity || null;
  const gatewayOrderId = paymentEntity?.order_id || null;
  const gatewayPaymentId = paymentEntity?.id || refundEntity?.payment_id || null;

  // Deduplicate via unique provider_event_id
  const { data: existingEvent } = await supabaseAdmin
    .from('payment_events')
    .select('id, processed')
    .eq('provider_event_id', eventId)
    .maybeSingle();

  if (existingEvent) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  let matchedOrder = null;
  if (gatewayOrderId) {
    const { data } = await supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_id, status, payment_status, total, order_items(variant_id, quantity)')
      .eq('razorpay_order_id', gatewayOrderId)
      .maybeSingle();
    matchedOrder = data;
  } else if (gatewayPaymentId) {
    const { data } = await supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_id, status, payment_status, total, order_items(variant_id, quantity)')
      .eq('razorpay_payment_id', gatewayPaymentId)
      .maybeSingle();
    matchedOrder = data;
  }

  const { data: insertedEvent, error: insertErr } = await supabaseAdmin
    .from('payment_events')
    .insert({
      provider: 'razorpay',
      provider_event_id: eventId,
      event_type: eventType,
      order_id: matchedOrder?.id || null,
      gateway_payment_id: gatewayPaymentId,
      signature_verified: true,
      processed: false,
      payload,
    })
    .select('id')
    .single();

  if (insertErr) {
    // Unique constraint race condition => safe duplicate
    if (insertErr.code === '23505') return res.status(200).json({ received: true, duplicate: true });
    return res.status(500).json({ error: insertErr.message });
  }

  try {
    if (eventType === 'payment.captured' && matchedOrder) {
      if (matchedOrder.payment_status !== 'paid') {
        const nextStatus = matchedOrder.status === 'pending' ? 'confirmed' : matchedOrder.status;
        await supabaseAdmin
          .from('orders')
          .update({
            status: nextStatus,
            payment_status: 'paid',
            razorpay_payment_id: gatewayPaymentId,
            updated_at: new Date().toISOString(),
          })
          .eq('id', matchedOrder.id);

        await supabaseAdmin
          .from('payment_attempts')
          .update({
            gateway_payment_id: gatewayPaymentId,
            method: paymentEntity?.method || null,
            status: 'captured',
            raw_response: paymentEntity,
            updated_at: new Date().toISOString(),
          })
          .eq('gateway_order_id', gatewayOrderId);

        await safeCommitStock(matchedOrder.order_items || [], matchedOrder.id);
        if (matchedOrder.customer_id) {
          await supabaseAdmin.from('carts').delete().eq('customer_id', matchedOrder.customer_id);
        }

        logAudit({
          actorEmail: 'razorpay-webhook',
          action: 'status_change',
          entityType: 'order',
          entityId: matchedOrder.id,
          details: {
            order_number: matchedOrder.order_number,
            old_status: matchedOrder.status,
            new_status: nextStatus,
            payment_status: 'paid',
            source: 'system',
          },
        });
      }
    } else if (eventType === 'payment.failed' && matchedOrder) {
      if (matchedOrder.payment_status !== 'paid' && matchedOrder.payment_status !== 'failed') {
        await supabaseAdmin
          .from('orders')
          .update({
            payment_status: 'failed',
            updated_at: new Date().toISOString(),
          })
          .eq('id', matchedOrder.id);

        await supabaseAdmin
          .from('payment_attempts')
          .update({
            gateway_payment_id: gatewayPaymentId,
            method: paymentEntity?.method || null,
            status: 'failed',
            failure_code: paymentEntity?.error_code || null,
            failure_reason: paymentEntity?.error_description || null,
            raw_response: paymentEntity,
            updated_at: new Date().toISOString(),
          })
          .eq('gateway_order_id', gatewayOrderId);

        await safeReleaseStock(matchedOrder.order_items || [], matchedOrder.id, 'payment_failed');

        await safeEmitAdminAlert({
          type: 'payment_failed',
          title: `Payment failed for ${matchedOrder.order_number}`,
          message: paymentEntity?.error_description || 'Razorpay payment capture failed',
          entityType: 'order',
          entityId: matchedOrder.id,
          severity: 'high',
        });
      }
    } else if (eventType === 'refund.processed' && refundEntity) {
      const gatewayRefundId = refundEntity.id;
      const refundAmount = Number(refundEntity.amount || 0) / 100;

      await supabaseAdmin
        .from('refunds')
        .update({
          status: 'processed',
          raw_response: refundEntity,
          updated_at: new Date().toISOString(),
        })
        .eq('gateway_refund_id', gatewayRefundId);

      if (matchedOrder) {
        const { data: processedRefunds } = await supabaseAdmin
          .from('refunds')
          .select('amount')
          .eq('order_id', matchedOrder.id)
          .eq('status', 'processed');

        const totalRefunded = (processedRefunds || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
        const isFullRefund = totalRefunded >= Number(matchedOrder.total || 0) || refundAmount >= Number(matchedOrder.total || 0);

        await supabaseAdmin
          .from('orders')
          .update({
            payment_status: isFullRefund ? 'refunded' : 'partially_refunded',
            ...(isFullRefund ? { status: 'refund_completed' } : {}),
            updated_at: new Date().toISOString(),
          })
          .eq('id', matchedOrder.id);
      }
    }

    await supabaseAdmin
      .from('payment_events')
      .update({ processed: true, processed_at: new Date().toISOString() })
      .eq('id', insertedEvent.id);

    res.status(200).json({ received: true });
  } catch (err) {
    await supabaseAdmin
      .from('payment_events')
      .update({ processing_error: err.message })
      .eq('id', insertedEvent.id);
    res.status(500).json({ error: err.message });
  }
});

// ─── Admin Refund Operations (with Maker-Checker Approval) ───

router.get('/refunds', requireAuth, optionalPermission('finance.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('refunds')
    .select('*, order:orders(order_number, customer_name, total, payment_method, payment_status)')
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ refunds: data || [], approval_threshold: getRefundApprovalThreshold() });
});

router.post('/refund', requireAuth, optionalPermission('refunds.create'), async (req, res) => {
  const { order_id, return_id, amount, reason, idempotency_key } = req.body;
  const refundAmount = Math.round(Number(amount || 0) * 100) / 100;

  if (!order_id || !Number.isFinite(refundAmount) || refundAmount <= 0) {
    return res.status(400).json({ error: 'order_id and a positive refund amount are required' });
  }

  const { data: order, error: orderError } = await supabaseAdmin
    .from('orders')
    .select('id, order_number, total, payment_method, payment_status, razorpay_payment_id')
    .eq('id', order_id)
    .single();

  if (orderError || !order) return res.status(404).json({ error: 'Order not found' });

  // Sum existing non-rejected/non-failed refunds to prevent over-refunding
  const { data: priorRefunds } = await supabaseAdmin
    .from('refunds')
    .select('amount, status')
    .eq('order_id', order_id)
    .in('status', ['pending_approval', 'initiated', 'processed']);

  const priorTotal = (priorRefunds || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
  const maxRefundable = Math.max(0, Math.round((Number(order.total) - priorTotal) * 100) / 100);

  if (refundAmount > maxRefundable) {
    return res.status(400).json({
      error: `Refund amount (₹${refundAmount}) exceeds remaining refundable balance (₹${maxRefundable})`,
    });
  }

  const threshold = getRefundApprovalThreshold();
  const needsApproval = refundAmount > threshold;
  const amountPaise = Math.round(refundAmount * 100);
  const idemKey = idempotency_key || `refund-${order_id}-${Date.now()}`;

  if (needsApproval) {
    const { data: refundRow, error: insertErr } = await supabaseAdmin
      .from('refunds')
      .insert({
        order_id,
        return_id: return_id || null,
        gateway: order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
        amount: refundAmount,
        amount_paise: amountPaise,
        reason: reason || null,
        status: 'pending_approval',
        approval_status: 'pending',
        requested_by: req.user.email,
        idempotency_key: idemKey,
      })
      .select()
      .single();

    if (insertErr) return res.status(400).json({ error: insertErr.message });

    logAudit({
      actorEmail: req.user.email,
      action: 'refund_requested',
      entityType: 'refund',
      entityId: refundRow.id,
      details: { order_number: order.order_number, amount: refundAmount, reason, approval_required: true },
    });

    return res.status(202).json({
      refund: refundRow,
      approval_required: true,
      message: `Refund exceeds ₹${threshold} threshold and requires maker-checker approval.`,
    });
  }

  // Execute immediately
  let gatewayRefund = null;
  let refundStatus = 'processed';
  if (order.payment_method === 'razorpay' && order.razorpay_payment_id) {
    if (!isRazorpayConfigured()) {
      return res.status(503).json({ error: 'Payment gateway not configured for Razorpay refund' });
    }
    try {
      gatewayRefund = await createRazorpayRefund({
        paymentId: order.razorpay_payment_id,
        amountPaise,
        notes: { order_number: order.order_number, reason: reason || 'Admin refund' },
      });
      refundStatus = gatewayRefund.status === 'processed' ? 'processed' : 'initiated';
    } catch (gwErr) {
      return res.status(gwErr.status || 502).json({ error: gwErr.message });
    }
  }

  const { data: refundRow, error: insertErr } = await supabaseAdmin
    .from('refunds')
    .insert({
      order_id,
      return_id: return_id || null,
      gateway: order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
      gateway_refund_id: gatewayRefund?.id || null,
      amount: refundAmount,
      amount_paise: amountPaise,
      reason: reason || null,
      status: refundStatus,
      approval_status: 'not_required',
      requested_by: req.user.email,
      idempotency_key: idemKey,
      raw_response: gatewayRefund,
    })
    .select()
    .single();

  if (insertErr) return res.status(400).json({ error: insertErr.message });

  const newTotalRefunded = priorTotal + refundAmount;
  const isFullRefund = newTotalRefunded >= Number(order.total);
  await supabaseAdmin
    .from('orders')
    .update({
      payment_status: isFullRefund ? 'refunded' : 'partially_refunded',
      status: refundStatus === 'processed' && isFullRefund ? 'refund_completed' : 'refund_initiated',
      updated_at: new Date().toISOString(),
    })
    .eq('id', order_id);

  logAudit({
    actorEmail: req.user.email,
    action: 'refund_created',
    entityType: 'refund',
    entityId: refundRow.id,
    details: {
      order_number: order.order_number,
      amount: refundAmount,
      gateway_refund_id: gatewayRefund?.id || null,
      status: refundStatus,
      reason,
    },
  });

  res.status(201).json({ refund: refundRow });
});

router.post('/refund/:id/approve', requireAuth, optionalPermission('refunds.approve'), async (req, res) => {
  const { data: refund, error: fetchErr } = await supabaseAdmin
    .from('refunds')
    .select('*, order:orders(id, order_number, total, payment_method, razorpay_payment_id)')
    .eq('id', req.params.id)
    .single();

  if (fetchErr || !refund) return res.status(404).json({ error: 'Refund not found' });
  if (refund.approval_status !== 'pending') {
    return res.status(400).json({ error: `Refund is not pending approval (current: ${refund.approval_status})` });
  }
  // Maker-checker control: requester cannot approve own refund
  if (refund.requested_by && req.user.email && refund.requested_by.toLowerCase() === req.user.email.toLowerCase()) {
    return res.status(403).json({ error: 'Maker-checker violation: you cannot approve your own refund request' });
  }

  let gatewayRefund = null;
  let nextStatus = 'processed';
  if (refund.gateway === 'razorpay' && refund.order?.razorpay_payment_id) {
    if (!isRazorpayConfigured()) {
      return res.status(503).json({ error: 'Payment gateway not configured for Razorpay refund' });
    }
    try {
      gatewayRefund = await createRazorpayRefund({
        paymentId: refund.order.razorpay_payment_id,
        amountPaise: refund.amount_paise || Math.round(Number(refund.amount) * 100),
        notes: { order_number: refund.order.order_number, approved_by: req.user.email },
      });
      nextStatus = gatewayRefund.status === 'processed' ? 'processed' : 'initiated';
    } catch (gwErr) {
      return res.status(gwErr.status || 502).json({ error: gwErr.message });
    }
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('refunds')
    .update({
      status: nextStatus,
      approval_status: 'approved',
      approved_by: req.user.email,
      approved_at: new Date().toISOString(),
      gateway_refund_id: gatewayRefund?.id || refund.gateway_refund_id,
      raw_response: gatewayRefund || refund.raw_response,
      updated_at: new Date().toISOString(),
    })
    .eq('id', refund.id)
    .select()
    .single();

  if (updateErr) return res.status(400).json({ error: updateErr.message });

  if (refund.order_id) {
    const { data: allRefunds } = await supabaseAdmin
      .from('refunds')
      .select('amount')
      .eq('order_id', refund.order_id)
      .in('status', ['initiated', 'processed']);
    const totalRefunded = (allRefunds || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
    const isFull = totalRefunded >= Number(refund.order?.total || 0);
    await supabaseAdmin
      .from('orders')
      .update({
        payment_status: isFull ? 'refunded' : 'partially_refunded',
        status: nextStatus === 'processed' && isFull ? 'refund_completed' : 'refund_initiated',
        updated_at: new Date().toISOString(),
      })
      .eq('id', refund.order_id);
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'refund_approved',
    entityType: 'refund',
    entityId: refund.id,
    details: { order_number: refund.order?.order_number, amount: refund.amount, requested_by: refund.requested_by },
  });

  res.json({ refund: updated });
});

router.post('/refund/:id/reject', requireAuth, optionalPermission('refunds.approve'), async (req, res) => {
  const { reason } = req.body;
  const { data: refund, error: fetchErr } = await supabaseAdmin
    .from('refunds')
    .select('id, approval_status, requested_by')
    .eq('id', req.params.id)
    .single();

  if (fetchErr || !refund) return res.status(404).json({ error: 'Refund not found' });
  if (refund.approval_status !== 'pending') {
    return res.status(400).json({ error: 'Refund is not pending approval' });
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('refunds')
    .update({
      status: 'rejected',
      approval_status: 'rejected',
      approved_by: req.user.email,
      approved_at: new Date().toISOString(),
      reason: reason || 'Rejected by approver',
      updated_at: new Date().toISOString(),
    })
    .eq('id', refund.id)
    .select()
    .single();

  if (updateErr) return res.status(400).json({ error: updateErr.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'refund_rejected',
    entityType: 'refund',
    entityId: refund.id,
    details: { reason },
  });

  res.json({ refund: updated });
});

export default router;
