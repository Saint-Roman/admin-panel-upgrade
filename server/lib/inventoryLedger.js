import { query } from '../config/db.js';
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
  const { rows } = await query(
    `SELECT pv.id, pv.sku, pv.size, pv.cup_size, pv.color,
            pv.stock_quantity, pv.reserved_quantity, pv.damaged_quantity,
            pv.quarantined_quantity, pv.inbound_quantity,
            pv.low_stock_threshold, pv.safety_stock,
            p.id AS _product_id, p.name AS _product_name
     FROM product_variants pv
     LEFT JOIN products p ON p.id = pv.product_id
     WHERE pv.id = $1
     LIMIT 1`,
    [variantId]
  );
  const row = rows[0];
  if (!row) return null;
  const { _product_id, _product_name, ...rest } = row;
  return {
    ...rest,
    product: _product_id ? { id: _product_id, name: _product_name } : null,
  };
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
      const { rows: settingsRows } = await query(
        'SELECT low_stock_alert_phone FROM settings WHERE id = 1 LIMIT 1'
      );
      const settings = settingsRows[0] ?? null;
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

  let data;
  try {
    const { rows } = await query(
      `SELECT reserve_variant_stock(
         p_variant_id => $1::uuid,
         p_qty => $2::int,
         p_order_id => $3::uuid,
         p_actor_id => $4::uuid
       ) AS result`,
      [variantId, Number(qty), orderId || null, actorId || null]
    );
    data = rows[0]?.result ?? null;
  } catch (error) {
    throw translateRpcError(error);
  }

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
  let data;
  try {
    const { rows } = await query(
      `SELECT release_variant_stock(
         p_variant_id => $1::uuid,
         p_qty => $2::int,
         p_order_id => $3::uuid,
         p_reason => $4::text,
         p_actor_id => $5::uuid
       ) AS result`,
      [variantId, Number(qty), orderId || null, reason || 'order_release', actorId || null]
    );
    data = rows[0]?.result ?? null;
  } catch (error) {
    throw translateRpcError(error);
  }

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

  let data;
  try {
    const { rows } = await query(
      `SELECT commit_variant_stock(
         p_variant_id => $1::uuid,
         p_qty => $2::int,
         p_order_id => $3::uuid,
         p_actor_id => $4::uuid
       ) AS result`,
      [variantId, Number(qty), orderId || null, actorId || null]
    );
    data = rows[0]?.result ?? null;
  } catch (error) {
    throw translateRpcError(error);
  }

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

  let data;
  try {
    const { rows } = await query(
      `SELECT adjust_variant_stock(
         p_variant_id => $1::uuid,
         p_delta => $2::int,
         p_reason => $3::text,
         p_note => $4::text,
         p_actor_id => $5::uuid,
         p_allow_negative => $6::boolean
       ) AS result`,
      [variantId, Number(delta), reason || 'manual_adjustment', note || null, actorId || null, Boolean(allowNegative)]
    );
    data = rows[0]?.result ?? null;
  } catch (error) {
    throw translateRpcError(error);
  }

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
  let data;
  try {
    const { rows } = await query(
      `SELECT record_return_disposition(
         p_variant_id => $1::uuid,
         p_qty => $2::int,
         p_disposition => $3::text,
         p_reference_id => $4::uuid,
         p_note => $5::text,
         p_actor_id => $6::uuid
       ) AS result`,
      [variantId, Number(qty), disposition, referenceId || null, note || null, actorId || null]
    );
    data = rows[0]?.result ?? null;
  } catch (error) {
    throw translateRpcError(error);
  }

  logAudit({
    actorEmail,
    action: 'inventory_return_disposition',
    entityType: 'product_variant',
    entityId: variantId,
    details: { qty: Number(qty), disposition, reference_id: referenceId, note, snapshot: data },
  });

  return data;
}
