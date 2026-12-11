import { supabaseAdmin } from '../config/supabase.js';
import * as authMiddleware from '../middleware/auth.js';
import { logAudit } from './audit.js';
import { computeAvailableStock, computeStockStatus } from './stockStatus.js';
import * as wa from './whatsapp.js';

/**
 * Forward-compatible RBAC helper: uses Person 3's requirePermission when merged into
 * server/middleware/auth.js, and acts as a safe pass-through until then.
 */
export const requirePermission =
  typeof authMiddleware.requirePermission === 'function'
    ? authMiddleware.requirePermission
    : () => (_req, _res, next) => next();

const STATUS_RANK = { in_stock: 0, low_stock: 1, out_of_stock: 2 };

function translateRpcError(error) {
  const rawMessage = error?.message || 'Inventory ledger operation failed';
  const match = /^([A-Z_]+):\s*(.*)$/.exec(rawMessage);
  const code = match ? match[1] : error?.code === 'P0001' ? 'INVENTORY_CONFLICT' : 'INVENTORY_ERROR';
  const message = match ? match[2] || rawMessage : rawMessage;

  const err = new Error(message);
  err.code = code;

  if (code === 'INSUFFICIENT_STOCK') {
    err.statusCode = 409;
  } else if (code === 'VARIANT_NOT_FOUND') {
    err.statusCode = 404;
  } else if (
    code === 'NEGATIVE_STOCK_NOT_ALLOWED' ||
    code === 'INVALID_QUANTITY' ||
    code === 'INVALID_DELTA' ||
    code === 'INVALID_DISPOSITION'
  ) {
    err.statusCode = 400;
  } else {
    err.statusCode = 400;
  }
  return err;
}

async function fetchVariantSnapshot(variantId) {
  const { data } = await supabaseAdmin
    .from('product_variants')
    .select(
      'id, sku, size, cup_size, color, stock_quantity, reserved_quantity, damaged_quantity, quarantined_quantity, inbound_quantity, low_stock_threshold, safety_stock, product:products(id, name)'
    )
    .eq('id', variantId)
    .maybeSingle();
  return data;
}

async function notifyLowStockIfWorsened(variantId, prevStatus) {
  try {
    const variant = await fetchVariantSnapshot(variantId);
    if (!variant) return;

    const newStatus = computeStockStatus(variant);
    if (STATUS_RANK[newStatus] <= STATUS_RANK[prevStatus]) return;

    const available = computeAvailableStock(variant);
    const label = [variant.size, variant.cup_size, variant.color].filter(Boolean).join(' / ');
    const statusLabel = newStatus === 'out_of_stock' ? 'OUT OF STOCK' : 'LOW STOCK';
    const text = `⚠️ ${statusLabel}: ${variant.product?.name ?? 'Unknown product'}${label ? ` (${label})` : ''} — ${available} available (${variant.stock_quantity} on hand)${variant.sku ? ` · SKU ${variant.sku}` : ''}`;

    // Best-effort WhatsApp ops alert
    if (wa.isConfigured()) {
      const { data: settings } = await supabaseAdmin
        .from('settings')
        .select('low_stock_alert_phone')
        .eq('id', 1)
        .maybeSingle();
      if (settings?.low_stock_alert_phone) {
        await wa.sendText(settings.low_stock_alert_phone, text);
      }
    }

    // Optional hook for Person 3's createAdminNotification if present
    try {
      const notificationsMod = await import('../routes/notifications.js');
      if (typeof notificationsMod.createAdminNotification === 'function') {
        await notificationsMod.createAdminNotification({
          category: 'low_stock',
          title: statusLabel,
          message: text,
          entityType: 'product_variant',
          entityId: variantId,
        });
      }
    } catch {
      // notifications helper optional
    }
  } catch (err) {
    console.error('[inventoryLedger] low-stock notification failed:', err.message);
  }
}

/**
 * Atomically reserves sellable stock for an order using row-level locking (FOR UPDATE).
 */
export async function reserveStock({ variantId, qty, orderId = null, actorId = null, actorEmail = null }) {
  const before = await fetchVariantSnapshot(variantId);
  const prevStatus = before ? computeStockStatus(before) : 'in_stock';

  const { data, error } = await supabaseAdmin.rpc('reserve_variant_stock', {
    p_variant_id: variantId,
    p_qty: Number(qty),
    p_order_id: orderId || null,
    p_actor_id: actorId || null,
  });

  if (error) throw translateRpcError(error);

  logAudit({
    actorEmail,
    action: 'inventory_reserve',
    entityType: 'product_variant',
    entityId: variantId,
    details: { qty: Number(qty), order_id: orderId, snapshot: data },
  });

  notifyLowStockIfWorsened(variantId, prevStatus);
  return data;
}

/**
 * Atomically releases reserved stock (e.g. on cancellation or reservation expiry).
 */
export async function releaseStock({
  variantId,
  qty,
  orderId = null,
  reason = 'order_release',
  actorId = null,
  actorEmail = null,
}) {
  const { data, error } = await supabaseAdmin.rpc('release_variant_stock', {
    p_variant_id: variantId,
    p_qty: Number(qty),
    p_order_id: orderId || null,
    p_reason: reason || 'order_release',
    p_actor_id: actorId || null,
  });

  if (error) throw translateRpcError(error);

  logAudit({
    actorEmail,
    action: 'inventory_release',
    entityType: 'product_variant',
    entityId: variantId,
    details: { qty: Number(qty), order_id: orderId, reason, snapshot: data },
  });

  return data;
}

/**
 * Atomically commits reserved/on-hand stock upon dispatch/shipment.
 */
export async function commitStock({ variantId, qty, orderId = null, actorId = null, actorEmail = null }) {
  const before = await fetchVariantSnapshot(variantId);
  const prevStatus = before ? computeStockStatus(before) : 'in_stock';

  const { data, error } = await supabaseAdmin.rpc('commit_variant_stock', {
    p_variant_id: variantId,
    p_qty: Number(qty),
    p_order_id: orderId || null,
    p_actor_id: actorId || null,
  });

  if (error) throw translateRpcError(error);

  logAudit({
    actorEmail,
    action: 'inventory_commit',
    entityType: 'product_variant',
    entityId: variantId,
    details: { qty: Number(qty), order_id: orderId, snapshot: data },
  });

  notifyLowStockIfWorsened(variantId, prevStatus);
  return data;
}

/**
 * Atomically adjusts on-hand stock with a delta and writes a ledger movement entry.
 */
export async function adjustStock({
  variantId,
  delta,
  reason = 'manual_adjustment',
  note = null,
  actorId = null,
  actorEmail = null,
  allowNegative = false,
}) {
  const before = await fetchVariantSnapshot(variantId);
  const prevStatus = before ? computeStockStatus(before) : 'in_stock';

  const { data, error } = await supabaseAdmin.rpc('adjust_variant_stock', {
    p_variant_id: variantId,
    p_delta: Number(delta),
    p_reason: reason || 'manual_adjustment',
    p_note: note || null,
    p_actor_id: actorId || null,
    p_allow_negative: Boolean(allowNegative),
  });

  if (error) throw translateRpcError(error);

  logAudit({
    actorEmail,
    action: 'inventory_adjust',
    entityType: 'product_variant',
    entityId: variantId,
    details: {
      delta: Number(delta),
      reason,
      note,
      before_stock: before?.stock_quantity ?? null,
      after_stock: data?.stock_quantity ?? null,
    },
  });

  notifyLowStockIfWorsened(variantId, prevStatus);
  return data;
}

/**
 * Records a returned item's QC disposition: 'restock', 'quarantine', 'damage', or 'write_off'.
 * Only 'restock' increases sellable ATS stock; 'quarantine' and 'damage'/'write_off' keep ATS unchanged.
 */
export async function recordReturnDisposition({
  variantId,
  qty,
  disposition,
  referenceId = null,
  note = null,
  actorId = null,
  actorEmail = null,
}) {
  const { data, error } = await supabaseAdmin.rpc('record_return_disposition', {
    p_variant_id: variantId,
    p_qty: Number(qty),
    p_disposition: disposition,
    p_reference_id: referenceId || null,
    p_note: note || null,
    p_actor_id: actorId || null,
  });

  if (error) throw translateRpcError(error);

  logAudit({
    actorEmail,
    action: 'inventory_return_disposition',
    entityType: 'product_variant',
    entityId: variantId,
    details: { qty: Number(qty), disposition, reference_id: referenceId, note, snapshot: data },
  });

  return data;
}
