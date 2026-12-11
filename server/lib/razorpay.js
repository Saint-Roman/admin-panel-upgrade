import crypto from 'node:crypto';
import { supabaseAdmin } from '../config/supabase.js';
import { validateCoupon } from './coupons.js';
import { logAudit } from './audit.js';

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

export function isRazorpayConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

export function getPublicRazorpayConfig() {
  const configured = isRazorpayConfigured();
  return {
    configured,
    key_id: configured ? process.env.RAZORPAY_KEY_ID : null,
  };
}

export function getRefundApprovalThreshold() {
  const raw = Number(process.env.REFUND_APPROVAL_THRESHOLD);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000;
}

function getAuthHeader() {
  const creds = `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`;
  return `Basic ${Buffer.from(creds).toString('base64')}`;
}

export async function createRazorpayOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  if (!isRazorpayConfigured()) {
    const err = new Error('Payment gateway not configured');
    err.status = 503;
    throw err;
  }

  const res = await fetch(`${RAZORPAY_API_BASE}/orders`, {
    method: 'POST',
    headers: {
      Authorization: getAuthHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: Math.round(Number(amountPaise)),
      currency,
      receipt: String(receipt).slice(0, 40),
      notes,
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error?.description || 'Failed to create Razorpay order');
    err.status = res.status;
    err.raw = body;
    throw err;
  }
  return body;
}

function safeTimingEqual(hexA, hexB) {
  if (!hexA || !hexB || typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  const bufA = Buffer.from(hexA, 'utf8');
  const bufB = Buffer.from(hexB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPaymentSignature({ razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
  if (!process.env.RAZORPAY_KEY_SECRET) return false;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return false;
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');
  return safeTimingEqual(expected, razorpay_signature);
}

export function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !rawBody || !signatureHeader) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  return safeTimingEqual(expected, signatureHeader);
}

export async function createRazorpayRefund({ paymentId, amountPaise, notes = {}, speed = 'normal' }) {
  if (!isRazorpayConfigured()) {
    const err = new Error('Payment gateway not configured');
    err.status = 503;
    throw err;
  }

  const payload = { speed, notes };
  if (amountPaise != null) payload.amount = Math.round(Number(amountPaise));

  const res = await fetch(`${RAZORPAY_API_BASE}/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    headers: {
      Authorization: getAuthHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error?.description || 'Failed to initiate Razorpay refund');
    err.status = res.status;
    err.raw = body;
    throw err;
  }
  return body;
}

// ─── Signed Order Confirmation Tokens (protects unauthenticated GET /api/public/orders/:orderNumber) ───

function getOrderTokenSecret() {
  return process.env.ORDER_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'saint-roman-order-token-secret';
}

export function generateConfirmationToken(orderNumber) {
  return crypto
    .createHmac('sha256', getOrderTokenSecret())
    .update(String(orderNumber))
    .digest('hex')
    .slice(0, 32);
}

export function verifyConfirmationToken(orderNumber, token) {
  if (!orderNumber || !token) return false;
  const expected = generateConfirmationToken(orderNumber);
  return safeTimingEqual(expected, String(token));
}

// ─── Shared Server-Side Checkout Pricing (Variant Prices + GST + Shipping Rates + Coupons) ───

export function generateOrderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
  return `SR-${stamp}-${rand}`;
}

export async function calculateShippingFee(subtotal, coupon = null) {
  if (coupon && coupon.type === 'free_shipping') return 0;

  const { data: rates, error } = await supabaseAdmin
    .from('shipping_rates')
    .select('min_order, rate, free_above, active')
    .eq('active', true)
    .order('min_order', { ascending: false });

  if (error || !rates || rates.length === 0) return 0;

  const matched = rates.find((r) => subtotal >= Number(r.min_order || 0));
  if (!matched) return 0;
  if (matched.free_above != null && subtotal >= Number(matched.free_above)) return 0;
  return Math.max(0, Number(matched.rate || 0));
}

export async function calculateCheckoutPricing(items, couponCode = null) {
  const variantIds = items.map((item) => item.variant_id);
  const { data: variants, error: variantsError } = await supabaseAdmin
    .from('product_variants')
    .select('id, sku, size, color, price, stock_quantity, reserved_quantity, product:products(id, name, hsn_code, gst_percent)')
    .in('id', variantIds);

  if (variantsError) {
    const err = new Error(variantsError.message);
    err.status = 500;
    throw err;
  }

  const variantMap = new Map((variants || []).map((v) => [v.id, v]));
  const lineItems = [];

  for (const item of items) {
    const variant = variantMap.get(item.variant_id);
    if (!variant) {
      const err = new Error(`Unknown product: ${item.variant_id}`);
      err.status = 400;
      throw err;
    }

    const quantity = Math.max(1, Number(item.quantity) || 1);
    const available = Math.max(0, Number(variant.stock_quantity || 0) - Number(variant.reserved_quantity || 0));
    if (available < quantity) {
      const err = new Error(`${variant.product?.name || 'Item'} only has ${available} left in stock`);
      err.status = 400;
      throw err;
    }

    const unitPrice = Number(variant.price || 0);
    const lineTotal = Math.round(unitPrice * quantity * 100) / 100;
    const gstPercent = Number(variant.product?.gst_percent || 0);
    // GST inclusive calculation standard for Indian D2C MRP pricing: tax portion inside lineTotal
    // If gst_percent > 0, tax = lineTotal * gstPercent / (100 + gstPercent)
    const gstAmount = gstPercent > 0
      ? Math.round((lineTotal * gstPercent / (100 + gstPercent)) * 100) / 100
      : 0;

    lineItems.push({
      variant_id: variant.id,
      sku: variant.sku || null,
      hsn_code: variant.product?.hsn_code || null,
      product_name: variant.product?.name || 'Product',
      variant_label: [variant.size, variant.color].filter(Boolean).join(' / ') || null,
      quantity,
      unit_price: unitPrice,
      line_total: lineTotal,
      gst_percent: gstPercent,
      gst_amount: gstAmount,
    });
  }

  const subtotal = Math.round(lineItems.reduce((sum, item) => sum + item.line_total, 0) * 100) / 100;
  const taxAmount = Math.round(lineItems.reduce((sum, item) => sum + item.gst_amount, 0) * 100) / 100;

  let discountAmount = 0;
  let appliedCoupon = null;
  if (couponCode) {
    const couponResult = await validateCoupon(couponCode, subtotal);
    if (!couponResult.valid) {
      const err = new Error(couponResult.message || 'Coupon is not valid');
      err.status = 400;
      throw err;
    }
    discountAmount = Math.round(Number(couponResult.discount || 0) * 100) / 100;
    appliedCoupon = couponResult.coupon;
  }

  const shippingFee = await calculateShippingFee(subtotal, appliedCoupon);
  const total = Math.max(0, Math.round((subtotal - discountAmount + shippingFee) * 100) / 100);

  return {
    lineItems,
    subtotal,
    taxAmount,
    discountAmount,
    shippingFee,
    total,
    appliedCoupon,
  };
}

export async function incrementCouponUsageAtomic(coupon) {
  if (!coupon?.code) return;
  const { error: rpcErr } = await supabaseAdmin.rpc('increment_coupon_usage', { p_code: coupon.code });
  if (rpcErr) {
    // Fallback if phase22 migration hasn't been run yet
    await supabaseAdmin
      .from('coupons')
      .update({ usage_count: Number(coupon.usage_count || 0) + 1 })
      .eq('code', coupon.code);
  }
}

// ─── Cross-Module Integration Bridges (Person 2: inventoryLedger.js, Person 3: notifications / permissions) ───

async function loadInventoryLedger() {
  try {
    return await import('./inventoryLedger.js');
  } catch {
    return null;
  }
}

export async function safeReserveStock(items, orderId) {
  const ledger = await loadInventoryLedger();
  if (ledger?.reserveStock) {
    return ledger.reserveStock(items, orderId);
  }
  // Local fallback matching Person 2's contract: increment reserved_quantity
  for (const item of items) {
    if (!item.variant_id) continue;
    const { data: v } = await supabaseAdmin
      .from('product_variants')
      .select('stock_quantity, reserved_quantity')
      .eq('id', item.variant_id)
      .single();
    if (!v) continue;
    const nextReserved = Number(v.reserved_quantity || 0) + Number(item.quantity || 0);
    await supabaseAdmin
      .from('product_variants')
      .update({ reserved_quantity: nextReserved, updated_at: new Date().toISOString() })
      .eq('id', item.variant_id);
  }
}

export async function safeCommitStock(items, orderId) {
  const ledger = await loadInventoryLedger();
  if (ledger?.commitStock) {
    return ledger.commitStock(items, orderId);
  }
  // Local fallback: reduce both stock_quantity and reserved_quantity
  for (const item of items) {
    if (!item.variant_id) continue;
    const { data: v } = await supabaseAdmin
      .from('product_variants')
      .select('stock_quantity, reserved_quantity')
      .eq('id', item.variant_id)
      .single();
    if (!v) continue;
    const qty = Number(item.quantity || 0);
    await supabaseAdmin
      .from('product_variants')
      .update({
        stock_quantity: Math.max(0, Number(v.stock_quantity || 0) - qty),
        reserved_quantity: Math.max(0, Number(v.reserved_quantity || 0) - qty),
        updated_at: new Date().toISOString(),
      })
      .eq('id', item.variant_id);
  }
}

export async function safeReleaseStock(items, orderId, reason = 'order_cancelled') {
  const ledger = await loadInventoryLedger();
  if (ledger?.releaseStock) {
    return ledger.releaseStock(items, orderId, reason);
  }
  // Local fallback: if reserved_quantity > 0 release reservation, else restore stock_quantity
  for (const item of items) {
    if (!item.variant_id) continue;
    const { data: v } = await supabaseAdmin
      .from('product_variants')
      .select('stock_quantity, reserved_quantity')
      .eq('id', item.variant_id)
      .single();
    if (!v) continue;
    const qty = Number(item.quantity || 0);
    if (Number(v.reserved_quantity || 0) >= qty) {
      await supabaseAdmin
        .from('product_variants')
        .update({
          reserved_quantity: Math.max(0, Number(v.reserved_quantity || 0) - qty),
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.variant_id);
    } else {
      await supabaseAdmin
        .from('product_variants')
        .update({
          stock_quantity: Number(v.stock_quantity || 0) + qty,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.variant_id);
    }
    await supabaseAdmin.from('inventory_adjustments').insert({
      variant_id: item.variant_id,
      change_quantity: qty,
      reason: 'cancel_restore',
      note: `Order ${orderId}: ${reason}`,
    }).then(() => {}, () => {});
  }
}

export async function safeRecordReturnDisposition({ variantId, quantity, disposition, returnId, actorId }) {
  const ledger = await loadInventoryLedger();
  if (ledger?.recordReturnDisposition) {
    return ledger.recordReturnDisposition({ variantId, quantity, disposition, returnId, actorId });
  }
  if (!variantId) return;
  const qty = Number(quantity || 0);
  if (disposition === 'restock') {
    const { data: v } = await supabaseAdmin
      .from('product_variants')
      .select('stock_quantity')
      .eq('id', variantId)
      .single();
    if (v) {
      await supabaseAdmin
        .from('product_variants')
        .update({ stock_quantity: Number(v.stock_quantity || 0) + qty, updated_at: new Date().toISOString() })
        .eq('id', variantId);
    }
    await supabaseAdmin.from('inventory_adjustments').insert({
      variant_id: variantId,
      change_quantity: qty,
      reason: 'return',
      note: `Return ${returnId} QC passed — restocked`,
      created_by: actorId || null,
    }).then(() => {}, () => {});
  } else {
    // quarantine or damaged — do NOT increment sellable stock_quantity; log audit/adjustment note
    await supabaseAdmin.from('inventory_adjustments').insert({
      variant_id: variantId,
      change_quantity: 0,
      reason: disposition === 'damaged' ? 'damaged' : 'quarantine',
      note: `Return ${returnId} disposition: ${disposition} (qty ${qty}, not restocked)`,
      created_by: actorId || null,
    }).then(() => {}, () => {});
  }
}

export async function safeEmitAdminAlert({ type, title, message, entityType, entityId, severity = 'warning' }) {
  try {
    const mod = await import('./notifications.js');
    if (mod?.createAdminNotification) {
      return await mod.createAdminNotification({ type, title, message, entityType, entityId, severity });
    }
  } catch {
    // Person 3's lib/notifications.js not merged yet — record in audit_logs so alert is never lost
  }
  await logAudit({
    actorEmail: 'system',
    action: `alert_${type}`,
    entityType: entityType || 'system',
    entityId: entityId || null,
    details: { title, message, severity },
  });
}

// Optional Person 3 permission middleware bridge — passes through to requireAuth when Person 3's
// requirePermission is not yet present on ../middleware/auth.js.
export function optionalPermission(permissionKey) {
  return async (req, res, next) => {
    try {
      const authMod = await import('../middleware/auth.js');
      if (typeof authMod.requirePermission === 'function') {
        return authMod.requirePermission(permissionKey)(req, res, next);
      }
    } catch {
      // fall through
    }
    return next();
  };
}
