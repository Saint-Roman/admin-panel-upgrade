import { Router } from 'express';
import crypto from 'node:crypto';
import { query } from '../config/db.js';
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
import {
  sendTransactionalOrderNotification,
  maybeSendFirstPurchaseWelcome,
} from '../lib/orderNotifications.js';

const router = Router();

async function fetchOrderItems(orderId) {
  const { rows } = await query(
    'SELECT variant_id, quantity FROM order_items WHERE order_id = $1',
    [orderId]
  );
  return rows;
}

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

    let order;
    try {
      const { rows } = await query(
        `INSERT INTO orders (
           order_number, customer_id, customer_name, customer_email, customer_phone,
           shipping_address, notes, subtotal, shipping_fee, tax_amount, discount_amount,
           coupon_code, total, status, payment_method, payment_status,
           razorpay_order_id, confirmation_token
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6::jsonb, $7, $8, $9, $10, $11,
           $12, $13, 'pending', 'razorpay', 'pending',
           $14, $15
         )
         RETURNING id, order_number, total, status, payment_status`,
        [
          orderNumber,
          req.customer.id,
          customer_name,
          customer_email || null,
          customer_phone,
          shipping_address != null ? JSON.stringify(shipping_address) : null,
          notes || null,
          pricing.subtotal,
          pricing.shippingFee,
          pricing.taxAmount,
          pricing.discountAmount,
          pricing.appliedCoupon?.code || null,
          pricing.total,
          rzpOrder.id,
          confirmationToken,
        ]
      );
      order = rows[0];
    } catch (orderError) {
      await safeReleaseStock(pricing.lineItems, orderNumber, 'db_order_insert_failed');
      return res.status(500).json({ error: orderError.message });
    }

    try {
      const itemValues = [];
      const itemPlaceholders = pricing.lineItems.map((li) => {
        const base = itemValues.length;
        itemValues.push(
          order.id,
          li.variant_id,
          li.sku,
          li.hsn_code,
          li.gst_percent,
          li.gst_amount,
          li.product_name,
          li.variant_label,
          li.quantity,
          li.unit_price,
          li.line_total
        );
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`;
      });

      await query(
        `INSERT INTO order_items (
           order_id, variant_id, sku, hsn_code, gst_percent, gst_amount,
           product_name, variant_label, quantity, unit_price, line_total
         )
         VALUES ${itemPlaceholders.join(', ')}`,
        itemValues
      );
    } catch (itemsError) {
      return res.status(500).json({ error: itemsError.message });
    }

    await query(
      `INSERT INTO payment_attempts (
         order_id, gateway, gateway_order_id, amount, amount_paise,
         currency, status, idempotency_key, raw_response
       )
       VALUES ($1, 'razorpay', $2, $3, $4, 'INR', 'created', $5, $6::jsonb)`,
      [
        order.id,
        rzpOrder.id,
        pricing.total,
        amountPaise,
        `rzp-order-${order.id}`,
        JSON.stringify(rzpOrder),
      ]
    );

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

  let order;
  try {
    const { rows } = await query(
      `SELECT id, order_number, customer_id, customer_name, customer_email, total, status, payment_status, confirmation_token
       FROM orders
       WHERE razorpay_order_id = $1
       LIMIT 1`,
      [razorpay_order_id]
    );
    order = rows[0] ?? null;
  } catch (orderError) {
    return res.status(500).json({ error: orderError.message });
  }

  if (!order) return res.status(404).json({ error: 'Order not found for this payment' });

  // Idempotent: if already paid, do not double-commit stock
  if (order.payment_status !== 'paid') {
    const orderItems = await fetchOrderItems(order.id);
    const nextStatus = order.status === 'pending' ? 'confirmed' : order.status;
    const nowIso = new Date().toISOString();

    await query(
      `UPDATE orders
       SET status = $1, payment_status = 'paid', razorpay_payment_id = $2, updated_at = $3
       WHERE id = $4`,
      [nextStatus, razorpay_payment_id, nowIso, order.id]
    );

    await query(
      `UPDATE payment_attempts
       SET gateway_payment_id = $1, status = 'captured', updated_at = $2
       WHERE gateway_order_id = $3`,
      [razorpay_payment_id, nowIso, razorpay_order_id]
    );

    await safeCommitStock(orderItems, order.id);

    if (order.customer_id) {
      await query('DELETE FROM carts WHERE customer_id = $1', [order.customer_id]);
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

    sendTransactionalOrderNotification({
      eventType: 'order_confirmed',
      order: { ...order, status: nextStatus, payment_status: 'paid' },
    }).catch(() => {});

    if (order.customer_id) {
      maybeSendFirstPurchaseWelcome({ customerId: order.customer_id }).catch(() => {});
    }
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
  const { rows: existingEventRows } = await query(
    'SELECT id, processed FROM payment_events WHERE provider_event_id = $1 LIMIT 1',
    [eventId]
  );

  if (existingEventRows[0]) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  let matchedOrder = null;
  if (gatewayOrderId) {
    const { rows } = await query(
      `SELECT id, order_number, customer_id, customer_name, customer_email, status, payment_status, total
       FROM orders
       WHERE razorpay_order_id = $1
       LIMIT 1`,
      [gatewayOrderId]
    );
    if (rows[0]) {
      const orderItems = await fetchOrderItems(rows[0].id);
      matchedOrder = { ...rows[0], order_items: orderItems };
    }
  } else if (gatewayPaymentId) {
    const { rows } = await query(
      `SELECT id, order_number, customer_id, customer_name, customer_email, status, payment_status, total
       FROM orders
       WHERE razorpay_payment_id = $1
       LIMIT 1`,
      [gatewayPaymentId]
    );
    if (rows[0]) {
      const orderItems = await fetchOrderItems(rows[0].id);
      matchedOrder = { ...rows[0], order_items: orderItems };
    }
  }

  let insertedEvent;
  try {
    const { rows } = await query(
      `INSERT INTO payment_events (
         provider, provider_event_id, event_type, order_id, gateway_payment_id,
         signature_verified, processed, payload
       )
       VALUES ('razorpay', $1, $2, $3, $4, true, false, $5::jsonb)
       RETURNING id`,
      [
        eventId,
        eventType,
        matchedOrder?.id || null,
        gatewayPaymentId,
        JSON.stringify(payload),
      ]
    );
    insertedEvent = rows[0];
  } catch (insertErr) {
    // Unique constraint race condition => safe duplicate
    if (insertErr.code === '23505') return res.status(200).json({ received: true, duplicate: true });
    return res.status(500).json({ error: insertErr.message });
  }

  try {
    if (eventType === 'payment.captured' && matchedOrder) {
      if (matchedOrder.payment_status !== 'paid') {
        const nextStatus = matchedOrder.status === 'pending' ? 'confirmed' : matchedOrder.status;
        const nowIso = new Date().toISOString();

        await query(
          `UPDATE orders
           SET status = $1, payment_status = 'paid', razorpay_payment_id = $2, updated_at = $3
           WHERE id = $4`,
          [nextStatus, gatewayPaymentId, nowIso, matchedOrder.id]
        );

        await query(
          `UPDATE payment_attempts
           SET gateway_payment_id = $1, method = $2, status = 'captured',
               raw_response = $3::jsonb, updated_at = $4
           WHERE gateway_order_id = $5`,
          [
            gatewayPaymentId,
            paymentEntity?.method || null,
            paymentEntity != null ? JSON.stringify(paymentEntity) : null,
            nowIso,
            gatewayOrderId,
          ]
        );

        await safeCommitStock(matchedOrder.order_items || [], matchedOrder.id);
        if (matchedOrder.customer_id) {
          await query('DELETE FROM carts WHERE customer_id = $1', [matchedOrder.customer_id]);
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

        sendTransactionalOrderNotification({
          eventType: 'order_confirmed',
          order: { ...matchedOrder, status: nextStatus, payment_status: 'paid' },
        }).catch(() => {});

        if (matchedOrder.customer_id) {
          maybeSendFirstPurchaseWelcome({ customerId: matchedOrder.customer_id }).catch(() => {});
        }
      }
    } else if (eventType === 'payment.failed' && matchedOrder) {
      if (matchedOrder.payment_status !== 'paid' && matchedOrder.payment_status !== 'failed') {
        const nowIso = new Date().toISOString();

        await query(
          `UPDATE orders
           SET payment_status = 'failed', updated_at = $1
           WHERE id = $2`,
          [nowIso, matchedOrder.id]
        );

        await query(
          `UPDATE payment_attempts
           SET gateway_payment_id = $1, method = $2, status = 'failed',
               failure_code = $3, failure_reason = $4, raw_response = $5::jsonb, updated_at = $6
           WHERE gateway_order_id = $7`,
          [
            gatewayPaymentId,
            paymentEntity?.method || null,
            paymentEntity?.error_code || null,
            paymentEntity?.error_description || null,
            paymentEntity != null ? JSON.stringify(paymentEntity) : null,
            nowIso,
            gatewayOrderId,
          ]
        );

        await safeReleaseStock(matchedOrder.order_items || [], matchedOrder.id, 'payment_failed');

        await safeEmitAdminAlert({
          type: 'payment_failed',
          title: `Payment failed for ${matchedOrder.order_number}`,
          message: paymentEntity?.error_description || 'Razorpay payment capture failed',
          entityType: 'order',
          entityId: matchedOrder.id,
          severity: 'high',
        });

        sendTransactionalOrderNotification({
          eventType: 'payment_failed',
          order: matchedOrder,
          meta: { reason: paymentEntity?.error_description || null },
        }).catch(() => {});
      }
    } else if (eventType === 'refund.processed' && refundEntity) {
      const gatewayRefundId = refundEntity.id;
      const refundAmount = Number(refundEntity.amount || 0) / 100;
      const nowIso = new Date().toISOString();

      await query(
        `UPDATE refunds
         SET status = 'processed', raw_response = $1::jsonb, updated_at = $2
         WHERE gateway_refund_id = $3`,
        [JSON.stringify(refundEntity), nowIso, gatewayRefundId]
      );

      if (matchedOrder) {
        const { rows: processedRefunds } = await query(
          `SELECT amount FROM refunds
           WHERE order_id = $1 AND status = 'processed'`,
          [matchedOrder.id]
        );

        const totalRefunded = (processedRefunds || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
        const isFullRefund = totalRefunded >= Number(matchedOrder.total || 0) || refundAmount >= Number(matchedOrder.total || 0);

        if (isFullRefund) {
          await query(
            `UPDATE orders
             SET payment_status = 'refunded', status = 'refund_completed', updated_at = $1
             WHERE id = $2`,
            [nowIso, matchedOrder.id]
          );
        } else {
          await query(
            `UPDATE orders
             SET payment_status = 'partially_refunded', updated_at = $1
             WHERE id = $2`,
            [nowIso, matchedOrder.id]
          );
        }
      }
    }

    await query(
      `UPDATE payment_events
       SET processed = true, processed_at = $1
       WHERE id = $2`,
      [new Date().toISOString(), insertedEvent.id]
    );

    res.status(200).json({ received: true });
  } catch (err) {
    await query(
      'UPDATE payment_events SET processing_error = $1 WHERE id = $2',
      [err.message, insertedEvent.id]
    ).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// ─── Admin Refund Operations (with Maker-Checker Approval) ───

router.get('/refunds', requireAuth, optionalPermission('finance.view'), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT r.*,
              o.order_number AS _order_number,
              o.customer_name AS _order_customer_name,
              o.total AS _order_total,
              o.payment_method AS _order_payment_method,
              o.payment_status AS _order_payment_status
       FROM refunds r
       LEFT JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC`
    );

    const refunds = rows.map(
      ({
        _order_number,
        _order_customer_name,
        _order_total,
        _order_payment_method,
        _order_payment_status,
        ...rest
      }) => ({
        ...rest,
        order: _order_number != null
          ? {
              order_number: _order_number,
              customer_name: _order_customer_name,
              total: _order_total,
              payment_method: _order_payment_method,
              payment_status: _order_payment_status,
            }
          : null,
      })
    );

    res.json({ refunds, approval_threshold: getRefundApprovalThreshold() });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/refund', requireAuth, optionalPermission('refunds.create'), async (req, res) => {
  const { order_id, return_id, amount, reason, idempotency_key } = req.body;
  const refundAmount = Math.round(Number(amount || 0) * 100) / 100;

  if (!order_id || !Number.isFinite(refundAmount) || refundAmount <= 0) {
    return res.status(400).json({ error: 'order_id and a positive refund amount are required' });
  }

  let order;
  try {
    const { rows } = await query(
      `SELECT id, order_number, total, payment_method, payment_status, razorpay_payment_id
       FROM orders
       WHERE id = $1
       LIMIT 1`,
      [order_id]
    );
    order = rows[0] ?? null;
  } catch {
    order = null;
  }

  if (!order) return res.status(404).json({ error: 'Order not found' });

  // Sum existing non-rejected/non-failed refunds to prevent over-refunding
  const { rows: priorRefunds } = await query(
    `SELECT amount, status FROM refunds
     WHERE order_id = $1 AND status = ANY($2::text[])`,
    [order_id, ['pending_approval', 'initiated', 'processed']]
  );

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
    let refundRow;
    try {
      const { rows } = await query(
        `INSERT INTO refunds (
           order_id, return_id, gateway, amount, amount_paise, reason,
           status, approval_status, requested_by, idempotency_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'pending_approval', 'pending', $7, $8)
         RETURNING *`,
        [
          order_id,
          return_id || null,
          order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
          refundAmount,
          amountPaise,
          reason || null,
          req.user.email,
          idemKey,
        ]
      );
      refundRow = rows[0];
    } catch (insertErr) {
      return res.status(400).json({ error: insertErr.message });
    }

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

  let refundRow;
  try {
    const { rows } = await query(
      `INSERT INTO refunds (
         order_id, return_id, gateway, gateway_refund_id, amount, amount_paise,
         reason, status, approval_status, requested_by, idempotency_key, raw_response
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'not_required', $9, $10, $11::jsonb)
       RETURNING *`,
      [
        order_id,
        return_id || null,
        order.payment_method === 'razorpay' ? 'razorpay' : 'manual',
        gatewayRefund?.id || null,
        refundAmount,
        amountPaise,
        reason || null,
        refundStatus,
        req.user.email,
        idemKey,
        gatewayRefund != null ? JSON.stringify(gatewayRefund) : null,
      ]
    );
    refundRow = rows[0];
  } catch (insertErr) {
    return res.status(400).json({ error: insertErr.message });
  }

  const newTotalRefunded = priorTotal + refundAmount;
  const isFullRefund = newTotalRefunded >= Number(order.total);
  await query(
    `UPDATE orders
     SET payment_status = $1, status = $2, updated_at = $3
     WHERE id = $4`,
    [
      isFullRefund ? 'refunded' : 'partially_refunded',
      refundStatus === 'processed' && isFullRefund ? 'refund_completed' : 'refund_initiated',
      new Date().toISOString(),
      order_id,
    ]
  );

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
  let refund = null;
  try {
    const { rows } = await query(
      `SELECT r.*,
              o.id AS _order_id,
              o.order_number AS _order_number,
              o.total AS _order_total,
              o.payment_method AS _order_payment_method,
              o.razorpay_payment_id AS _order_razorpay_payment_id
       FROM refunds r
       LEFT JOIN orders o ON o.id = r.order_id
       WHERE r.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    if (rows[0]) {
      const {
        _order_id,
        _order_number,
        _order_total,
        _order_payment_method,
        _order_razorpay_payment_id,
        ...rest
      } = rows[0];
      refund = {
        ...rest,
        order: _order_id
          ? {
              id: _order_id,
              order_number: _order_number,
              total: _order_total,
              payment_method: _order_payment_method,
              razorpay_payment_id: _order_razorpay_payment_id,
            }
          : null,
      };
    }
  } catch {
    refund = null;
  }

  if (!refund) return res.status(404).json({ error: 'Refund not found' });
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

  const nowIso = new Date().toISOString();
  const nextRawResponse = gatewayRefund || refund.raw_response;
  let updated;
  try {
    const { rows } = await query(
      `UPDATE refunds
       SET status = $1,
           approval_status = 'approved',
           approved_by = $2,
           approved_at = $3,
           gateway_refund_id = $4,
           raw_response = $5::jsonb,
           updated_at = $6
       WHERE id = $7
       RETURNING *`,
      [
        nextStatus,
        req.user.email,
        nowIso,
        gatewayRefund?.id || refund.gateway_refund_id,
        nextRawResponse != null ? JSON.stringify(nextRawResponse) : null,
        nowIso,
        refund.id,
      ]
    );
    updated = rows[0];
  } catch (updateErr) {
    return res.status(400).json({ error: updateErr.message });
  }

  if (refund.order_id) {
    const { rows: allRefunds } = await query(
      `SELECT amount FROM refunds
       WHERE order_id = $1 AND status = ANY($2::text[])`,
      [refund.order_id, ['initiated', 'processed']]
    );
    const totalRefunded = (allRefunds || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
    const isFull = totalRefunded >= Number(refund.order?.total || 0);
    await query(
      `UPDATE orders
       SET payment_status = $1, status = $2, updated_at = $3
       WHERE id = $4`,
      [
        isFull ? 'refunded' : 'partially_refunded',
        nextStatus === 'processed' && isFull ? 'refund_completed' : 'refund_initiated',
        new Date().toISOString(),
        refund.order_id,
      ]
    );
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
  let refund = null;
  try {
    const { rows } = await query(
      'SELECT id, approval_status, requested_by FROM refunds WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    refund = rows[0] ?? null;
  } catch {
    refund = null;
  }

  if (!refund) return res.status(404).json({ error: 'Refund not found' });
  if (refund.approval_status !== 'pending') {
    return res.status(400).json({ error: 'Refund is not pending approval' });
  }

  const nowIso = new Date().toISOString();
  let updated;
  try {
    const { rows } = await query(
      `UPDATE refunds
       SET status = 'rejected',
           approval_status = 'rejected',
           approved_by = $1,
           approved_at = $2,
           reason = $3,
           updated_at = $4
       WHERE id = $5
       RETURNING *`,
      [req.user.email, nowIso, reason || 'Rejected by approver', nowIso, refund.id]
    );
    updated = rows[0];
  } catch (updateErr) {
    return res.status(400).json({ error: updateErr.message });
  }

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
